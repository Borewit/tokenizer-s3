import { Readable } from 'node:stream';
import { GetObjectCommand, type GetObjectRequest } from '@aws-sdk/client-s3';
import { type IRangeRequestClient, type IRangeRequestResponse, parseContentRange } from '@tokenizer/range';

type ByteRangeRequest = [number, number];

export interface S3RequestResponse {
  ContentType?: string;
  ContentRange?: string;
  ContentLength?: number;
  ETag?: string;
  Body?: unknown;
}

/**
 * Response of which the body has to be read entirely, or released.
 */
export interface S3OpenResponse {
  response: S3RequestResponse;
  /** Stop the download and free the connection. Can be called more than once, also after reading the body. */
  release(): void;
}

export interface S3RequestClient {
  send(command: GetObjectCommand, options?: { abortSignal?: AbortSignal }): Promise<S3RequestResponse>;
}

function isRangeNotSatisfiable(error: unknown): boolean {
  const { name, $metadata } = (error ?? {}) as { name?: string; $metadata?: { httpStatusCode?: number } };
  return name === 'InvalidRange' || $metadata?.httpStatusCode === 416;
}

function isPreconditionFailed(error: unknown): boolean {
  const { name, $metadata } = (error ?? {}) as { name?: string; $metadata?: { httpStatusCode?: number } };
  return name === 'PreconditionFailed' || $metadata?.httpStatusCode === 412;
}

function createObjectChangedError(cause?: unknown): Error {
  return new Error('The S3 object changed while it was being read', { cause });
}

function isEmptyObject(response: S3RequestResponse): boolean {
  return response.ContentRange === undefined && response.ContentLength === 0;
}

function createEmptyResponse(response: S3RequestResponse): IRangeRequestResponse {
  return {
    size: 0,
    mimeType: response.ContentType,
    contentRange: { instanceLength: 0 },
    acceptPartialRequests: true,
    arrayBuffer: () => Promise.resolve(new Uint8Array(0))
  };
}

/**
 * Use S3-client to execute actual HTTP-requests.
 */
export class S3Request implements IRangeRequestClient {
  private readonly abortController = new AbortController();
  /** Each request has to return the version of the object of the first response, as the caller did not select one. */
  private readonly pinVersion: boolean;
  /** ETag of the first response, sent as `If-Match` with the requests that follow. */
  private etag?: string;

  constructor(
    private s3: S3RequestClient,
    private objRequest: GetObjectRequest
  ) {
    this.pinVersion = objRequest.VersionId === undefined && objRequest.IfMatch === undefined;
  }

  /**
   * Concatenate given array of Uint8Arrays
   * @param arrays Array of Uint8Arrays
   */
  private static mergeUint8Arrays(...arrays: Uint8Array[]): Uint8Array {
    const totalSize = arrays.reduce((acc, e) => acc + e.length, 0);
    const merged = new Uint8Array(totalSize);

    arrays.forEach((array, i, arrays) => {
      const offset = arrays.slice(0, i).reduce((acc, e) => acc + e.length, 0);
      merged.set(array, offset);
    });

    return merged;
  }

  /**
   * Read the body of a response into memory
   * @param response Response to read
   * @param maxLength Maximum number of bytes to accept
   */
  public async buildArrayBuffer(response: S3RequestResponse, maxLength: number): Promise<Uint8Array> {
    const buffers: Uint8Array[] = [];
    let length = 0;
    if (response.Body instanceof Readable) {
      for await (const chunk of response.Body) {
        length += chunk.length;
        if (length > maxLength) {
          throw new Error(`S3 response exceeds the ${maxLength} bytes requested`);
        }
        buffers.push(chunk);
      }
      return S3Request.mergeUint8Arrays(...buffers);
    }
    throw new Error('body expected to be an instance of Readable ');
  }

  public async getResponse(_method: string | undefined, range: ByteRangeRequest): Promise<IRangeRequestResponse> {
    let ranged: S3OpenResponse;
    try {
      ranged = await this.getRangedRequest(range);
    } catch (error) {
      // An empty object has no first byte to return
      const empty = range[0] === 0 && isRangeNotSatisfiable(error) ? await this.getEmptyObject() : undefined;
      if (empty) {
        return empty;
      }
      throw error;
    }
    const { response, release } = ranged;
    try {
      if (isEmptyObject(response)) {
        return createEmptyResponse(response);
      }
      const contentRange = parseContentRange(response.ContentRange as string);
      const requestedLength = range[1] - range[0] + 1;
      const { firstBytePosition, lastBytePosition } = contentRange;
      if (firstBytePosition !== range[0]) {
        throw new Error(`S3 response ${response.ContentRange} does not start at the requested position ${range[0]}`);
      }
      if (
        firstBytePosition !== undefined &&
        lastBytePosition !== undefined &&
        lastBytePosition - firstBytePosition + 1 > requestedLength
      ) {
        throw new Error(`S3 response ${response.ContentRange} exceeds the ${requestedLength} bytes requested`);
      }
      // Read the body right away: an unread body keeps the connection occupied,
      // and the range tokenizer does not always read the body of its initial request.
      const data = await this.buildArrayBuffer(response, requestedLength);

      return {
        size: contentRange?.instanceLength as number,
        mimeType: response.ContentType,
        contentRange,
        acceptPartialRequests: true,
        arrayBuffer: () => Promise.resolve(data)
      };
    } finally {
      release();
    }
  }

  /**
   * Request the entire object, to confirm it is empty and to get its MIME-type
   * @return Response, or undefined if the object is not empty
   */
  private async getEmptyObject(): Promise<IRangeRequestResponse | undefined> {
    const { response, release } = await this.getObject();
    release();
    return isEmptyObject(response) ? createEmptyResponse(response) : undefined;
  }

  /**
   * Do a ranged request
   * @param range Range request
   */
  public getRangedRequest(range: ByteRangeRequest): Promise<S3OpenResponse> {
    return this.send({
      ...this.objRequest,
      Range: `bytes=${range[0]}-${range[1]}`
    });
  }

  /**
   * Request the object as specified by the caller
   */
  public getObject(): Promise<S3OpenResponse> {
    return this.send(this.objRequest);
  }

  private async send(request: GetObjectRequest): Promise<S3OpenResponse> {
    // Each request has its own controller, to release one response without aborting other requests
    const controller = new AbortController();
    const { signal } = this.abortController;
    let response: S3RequestResponse | undefined;
    const abort = () => {
      // Both are required, as the AWS SDK may have wrapped the stream of the connection to validate a checksum:
      // aborting the request releases the connection, destroying the body ends a pending read of the wrapper.
      controller.abort();
      if (response?.Body instanceof Readable) {
        response.Body.destroy();
      }
    };
    if (signal.aborted) {
      abort();
    } else {
      signal.addEventListener('abort', abort, { once: true });
    }

    const release = () => {
      signal.removeEventListener('abort', abort);
      if (response?.Body instanceof Readable && response.Body.readableEnded) {
        return; // Read entirely: leave the connection open for the next request
      }
      abort();
    };

    const etag = this.etag;
    try {
      response = await this.s3.send(new GetObjectCommand(etag ? { ...request, IfMatch: etag } : request), {
        abortSignal: controller.signal
      });
      if (controller.signal.aborted) {
        abort(); // Aborted before the body was known
      }
      this.checkVersion(response);
      return { response, release };
    } catch (error) {
      release();
      throw etag && isPreconditionFailed(error) ? createObjectChangedError(error) : error;
    }
  }

  /**
   * Remember the ETag of the first response, and check it for the responses that follow,
   * also when the endpoint ignored the `If-Match` condition.
   */
  private checkVersion(response: S3RequestResponse): void {
    if (!this.pinVersion || response.ETag === undefined) {
      return;
    }
    if (this.etag === undefined) {
      // A weak ETag never matches the condition
      if (!response.ETag.startsWith('W/')) {
        this.etag = response.ETag;
      }
    } else if (response.ETag !== this.etag) {
      throw createObjectChangedError();
    }
  }

  abort(): void {
    this.abortController.abort();
  }
}
