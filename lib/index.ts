import type { Readable } from 'node:stream';
import type { GetObjectRequest } from '@aws-sdk/client-s3';
import { parseContentRange, tokenizer } from '@tokenizer/range';
import { fromStream, type IRandomAccessTokenizer, type ITokenizer } from 'strtok3';
import { type S3ChunkedTokenizerOptions, type S3TokenizerOptions, validateMaxBufferSize } from './options.js';
import { S3Request, type S3RequestClient, type S3RequestResponse } from './s3-request.js';

export type { S3ChunkedTokenizerOptions, S3TokenizerOptions } from './options.js';

/**
 * Initialize streaming tokenizer
 * @param s3 client
 * @param objRequest S3 object request; with a `Range`, only that part of the object is read
 * @param options Tokenizer options
 * @return Tokenizer, reading the object as a stream
 */
export async function makeStreamingTokenizerFromS3(
  s3: S3RequestClient,
  objRequest: GetObjectRequest,
  options: S3TokenizerOptions = {}
): Promise<ITokenizer> {
  const { abortSignal, maxBufferSize } = options;
  validateMaxBufferSize(maxBufferSize);
  abortSignal?.throwIfAborted();

  const s3request = new S3Request(s3, objRequest);
  // Cancel pending requests; the tokenizer takes over once initialized
  const abortInitialization = () => s3request.abort();
  abortSignal?.addEventListener('abort', abortInitialization, { once: true });
  try {
    // The response to a range specified by the caller tells its size, otherwise determine the size of the object first
    const info = objRequest.Range === undefined ? await s3request.getResponse('GET', [0, 0]) : undefined;
    const { response, release } = await s3request.getObject();
    try {
      const tokenizer = await fromStream(response.Body as Readable, {
        abortSignal,
        maxBufferSize,
        fileInfo: {
          mimeType: info ? info.mimeType : response.ContentType,
          size: info ? info.size : getRangeSize(response)
        }
      });
      abortSignal?.throwIfAborted(); // Aborted while creating the tokenizer
      rejectWithAbortReason(tokenizer, abortSignal);
      return releaseOnClose(tokenizer, release);
    } catch (error) {
      release();
      throw error;
    }
  } catch (error) {
    // The S3 client rejects with its own error: report the abort reason instead
    abortSignal?.throwIfAborted();
    throw error;
  } finally {
    abortSignal?.removeEventListener('abort', abortInitialization);
  }
}

/**
 * Get the number of bytes of a response to a range specified by the caller
 */
function getRangeSize(response: S3RequestResponse): number {
  if (!response.ContentRange) {
    throw new Error('S3 did not return the requested range');
  }
  const { firstBytePosition, lastBytePosition } = parseContentRange(response.ContentRange);
  return (lastBytePosition as number) - (firstBytePosition as number) + 1;
}

/**
 * Release the S3 response when the tokenizer is closed or aborted.
 * The tokenizer does not destroy the stream it reads from, and the caller has no access to it.
 */
function releaseOnClose(tokenizer: ITokenizer, release: () => void): ITokenizer {
  for (const method of ['close', 'abort'] as const) {
    const original = tokenizer[method].bind(tokenizer);
    tokenizer[method] = async () => {
      try {
        await original();
      } finally {
        release();
      }
    };
  }
  return tokenizer;
}

/**
 * Once aborted, reject reads with the reason of the abort signal, instead of any other error.
 */
function rejectWithAbortReason(tokenizer: ITokenizer, abortSignal?: AbortSignal): void {
  if (!abortSignal) {
    return;
  }
  type ReadMethod = (...args: unknown[]) => Promise<unknown>;
  const methods = tokenizer as unknown as Record<string, ReadMethod>;
  // The other read methods use readBuffer and peekBuffer
  for (const name of ['readBuffer', 'peekBuffer', 'readToken', 'peekToken'] satisfies (keyof ITokenizer)[]) {
    const original = methods[name].bind(tokenizer);
    methods[name] = async (...args) => {
      abortSignal.throwIfAborted();
      try {
        return await original(...args);
      } catch (error) {
        abortSignal.throwIfAborted();
        throw error;
      }
    };
  }
}

/**
 * Initialize chunked / random access tokenizer to S3 object
 * @param s3 S3 client
 * @param objRequest S3 object request, without a `Range`
 * @param options Tokenizer options
 * @return Tokenizer supporting random-access
 */
export async function makeChunkedTokenizerFromS3(
  s3: S3RequestClient,
  objRequest: GetObjectRequest,
  options: S3ChunkedTokenizerOptions = {}
): Promise<IRandomAccessTokenizer> {
  if (objRequest.Range !== undefined) {
    throw new Error(
      'Range is not supported by the chunked tokenizer, which requests ranges itself. ' +
        'Use createTokenizerView() of strtok3 to read a part of the object.'
    );
  }
  const { abortSignal, maxBufferSize, initialChunkSize, minimumChunkSize } = options;
  const s3request = new S3Request(s3, objRequest);
  const chunkedTokenizer = await tokenizer(s3request, {
    avoidHeadRequests: true,
    abortSignal,
    maxBufferSize,
    initialChunkSize,
    minimumChunkSize
  });
  rejectWithAbortReason(chunkedTokenizer, abortSignal);
  return chunkedTokenizer;
}
