import { Readable } from 'node:stream';
import { assert, describe, it } from 'vitest';
import { S3Request, type S3RequestClient, type S3RequestResponse } from '../lib/s3-request.js';

const objRequest = { Bucket: 'bucket', Key: 'key' };

function getError(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    error => error
  );
}

describe('S3Request', () => {
  it('sends a request after abort() with an aborted signal', async () => {
    const reason = new Error('Request aborted');
    const aborted: (boolean | undefined)[] = [];
    const s3: S3RequestClient = {
      send: async (_command, options) => {
        aborted.push(options?.abortSignal?.aborted);
        throw reason;
      }
    };
    const request = new S3Request(s3, objRequest);
    request.abort();
    assert.strictEqual(await getError(request.getResponse('GET', [0, 3])), reason);
    assert.deepEqual(aborted, [true]);
  });

  it('destroys the body of a client which responds after abort()', async () => {
    const body = Readable.from([new Uint8Array(4)], { objectMode: false });
    let respond: (response: S3RequestResponse) => void = () => undefined;
    const s3: S3RequestClient = {
      send: () =>
        new Promise(resolve => {
          respond = resolve;
        })
    };
    const request = new S3Request(s3, objRequest);
    const pending = getError(request.getResponse('GET', [0, 3]));
    request.abort();
    respond({ ContentRange: 'bytes 0-3/4', Body: body });
    assert.instanceOf(await pending, Error);
    assert.isTrue(body.destroyed, 'body destroyed');
  });

  it('rejects a response without a readable body', async () => {
    const s3: S3RequestClient = { send: async () => ({ ContentRange: 'bytes 0-3/4' }) };
    const error = await getError(new S3Request(s3, objRequest).getResponse('GET', [0, 3]));
    assert.instanceOf(error, Error);
    assert.match((error as Error).message, /instance of Readable/);
  });
});
