/**
 * Options of both the streaming and the chunked tokenizer
 */
export interface S3TokenizerOptions {
  /**
   * Cancels the initialization, pending reads and the download.
   * Reads reject with the reason of the signal. Use `AbortSignal.timeout(ms)` to set a timeout.
   */
  abortSignal?: AbortSignal;

  /**
   * Maximum number of bytes allocated for a single token, or for looking ahead in a stream.
   * A token exceeding it is rejected with a `BufferSizeError`.
   * Must be a positive safe integer or Infinity; default Infinity.
   */
  maxBufferSize?: number;
}

/**
 * Options of the chunked / random-access tokenizer
 */
export interface S3ChunkedTokenizerOptions extends S3TokenizerOptions {
  /**
   * Number of bytes requested to determine the size of the object, at least `minimumChunkSize`; default 4096.
   */
  initialChunkSize?: number;

  /**
   * Minimum number of bytes to request from S3 at once; default 1024.
   */
  minimumChunkSize?: number;
}

/**
 * Reject an invalid limit before sending a request
 */
export function validateMaxBufferSize(maxBufferSize: number | undefined): void {
  if (
    maxBufferSize !== undefined &&
    maxBufferSize !== Number.POSITIVE_INFINITY &&
    !(Number.isSafeInteger(maxBufferSize) && maxBufferSize > 0)
  ) {
    throw new RangeError('maxBufferSize must be a positive safe integer or Infinity');
  }
}
