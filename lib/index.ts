import type { Readable } from 'node:stream';
import type { GetObjectRequest } from '@aws-sdk/client-s3';
import { tokenizer } from '@tokenizer/range';
import { fromStream, type IRandomAccessTokenizer, type ITokenizer } from 'strtok3';
import { S3Request, type S3RequestClient } from './s3-request.js';

/**
 * Initialize streaming tokenizer
 * @param s3 client
 * @param objRequest S3 object request
 * @return Tokenizer supporting random-access
 */
export async function makeStreamingTokenizerFromS3(
  s3: S3RequestClient,
  objRequest: GetObjectRequest
): Promise<ITokenizer> {
  const s3request = new S3Request(s3, objRequest);
  const info = await s3request.getResponse('GET', [0, 0]);
  const { response, release } = await s3request.getObject();
  try {
    const tokenizer = await fromStream(response.Body as Readable, {
      fileInfo: {
        mimeType: info.mimeType,
        size: info.size
      }
    });
    return releaseOnClose(tokenizer, release);
  } catch (error) {
    release();
    throw error;
  }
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
 * Initialize chunked / random access tokenizer to S3 object
 * @param s3 S3 client
 * @param objRequest S3 object request
 * @return Streaming tokenizer
 */
export async function makeChunkedTokenizerFromS3(
  s3: S3RequestClient,
  objRequest: GetObjectRequest
): Promise<IRandomAccessTokenizer> {
  const s3request = new S3Request(s3, objRequest);
  return tokenizer(s3request, {
    avoidHeadRequests: true
  });
}
