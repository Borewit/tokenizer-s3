import { getEventListeners } from 'node:events';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { type GetObjectRequest, S3Client } from '@aws-sdk/client-s3';
import { BufferSizeError, type ITokenizer } from 'strtok3';
import { afterEach, assert, describe, it } from 'vitest';
import { makeChunkedTokenizerFromS3, makeStreamingTokenizerFromS3, type S3TokenizerOptions } from '../lib/index.js';
import type { S3RequestClient } from '../lib/s3-request.js';
import { createPatternData } from './fake-s3-client.js';
import { S3CompatibleServer, type S3CompatibleServerOptions } from './s3-compatible-server.js';

const size = 4 * 1024 * 1024;
const stallFrom = 100_000;
const reason = new Error('Cancelled by the test');

function byteToken(len: number) {
  return { len, get: (array: Uint8Array) => array.length };
}

async function getError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected a rejection');
}

describe('Tokenizer options', { timeout: 5000 }, () => {
  let server: S3CompatibleServer;
  let client: S3Client;

  async function start(options?: S3CompatibleServerOptions) {
    server = new S3CompatibleServer(options);
    const data = createPatternData(size);
    server.addObject('plain', { data });
    server.addObject('stalled', { data, stallFrom });
    server.addObject('no-response', { data, stallResponse: true });
    server.addObject('stalled-start', { data, stallFrom: 0 });
    // The SDK wraps the body of a response with a checksum in another stream
    server.addObject('stalled-start-checksum', {
      data,
      stallFrom: 0,
      rangeHeaders: { 'x-amz-checksum-crc32': 'AAAAAA==' }
    });
    client = new S3Client({
      region: 'us-east-1',
      endpoint: await server.start(),
      forcePathStyle: true,
      maxAttempts: 1,
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' }
    });
  }

  afterEach(async () => {
    client.destroy();
    await server.stop();
  });

  function objectRequest(key: string): GetObjectRequest {
    return { Bucket: server.bucket, Key: key };
  }

  /** Wait until the server no longer sends any response: completed, or disconnected by the client */
  async function downloadsStopped() {
    while (server.openResponses > 0) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  }

  type Factory = (
    s3: S3RequestClient,
    objRequest: GetObjectRequest,
    options?: S3TokenizerOptions
  ) => Promise<ITokenizer>;

  const factories: [string, Factory][] = [
    ['makeStreamingTokenizerFromS3', makeStreamingTokenizerFromS3],
    ['makeChunkedTokenizerFromS3', makeChunkedTokenizerFromS3]
  ];

  for (const [name, makeTokenizer] of factories) {
    describe(name, () => {
      describe('abortSignal', () => {
        it('rejects without a request when already aborted', async () => {
          await start();
          const error = await getError(
            makeTokenizer(client, objectRequest('plain'), { abortSignal: AbortSignal.abort(reason) })
          );
          assert.strictEqual(error, reason);
          assert.lengthOf(server.requests, 0);
        });

        it('cancels the initialization while waiting for the response', async () => {
          await start();
          const controller = new AbortController();
          const pending = getError(
            makeTokenizer(client, objectRequest('no-response'), { abortSignal: controller.signal })
          );
          while (server.openResponses === 0) {
            await new Promise(resolve => setTimeout(resolve, 5));
          }
          controller.abort(reason);
          assert.strictEqual(await pending, reason);
          await downloadsStopped();
          assert.lengthOf(getEventListeners(controller.signal, 'abort'), 0, 'listeners');
        });

        it('takes precedence over other errors once aborted', async () => {
          await start();
          const controller = new AbortController();
          const tokenizer = await makeTokenizer(client, objectRequest('plain'), {
            abortSignal: controller.signal,
            maxBufferSize: 1024
          });
          controller.abort(reason);
          assert.strictEqual(await getError(tokenizer.readToken(byteToken(1025))), reason, 'readToken');
          assert.strictEqual(await getError(tokenizer.peekToken(byteToken(1025))), reason, 'peekToken');
          await tokenizer.close();
        });

        it('cancels a pending read and the download, and rejects later reads', async () => {
          await start();
          const controller = new AbortController();
          const tokenizer = await makeTokenizer(client, objectRequest('stalled'), { abortSignal: controller.signal });
          const pending = getError(tokenizer.readBuffer(new Uint8Array(2 * stallFrom)));
          await new Promise(resolve => setTimeout(resolve, 50));
          controller.abort(reason);
          assert.strictEqual(await pending, reason, 'pending read');
          await downloadsStopped();
          assert.strictEqual(await getError(tokenizer.readToken(byteToken(4))), reason, 'readToken');
          assert.strictEqual(await getError(tokenizer.peekBuffer(new Uint8Array(4))), reason, 'peekBuffer');
          await tokenizer.close();
        });

        it('supports a timeout', async () => {
          await start();
          const tokenizer = await makeTokenizer(client, objectRequest('stalled'), {
            abortSignal: AbortSignal.timeout(200)
          });
          const error = await getError(tokenizer.readBuffer(new Uint8Array(2 * stallFrom)));
          assert.strictEqual((error as Error).name, 'TimeoutError');
          await tokenizer.close();
        });

        it('does not affect another tokenizer using the same client', async () => {
          await start();
          const controller = new AbortController();
          const first = await makeTokenizer(client, objectRequest('stalled'), { abortSignal: controller.signal });
          const second = await makeTokenizer(client, objectRequest('plain'));
          controller.abort(reason);
          assert.strictEqual(await second.readBuffer(new Uint8Array(size)), size);
          await first.close();
          await second.close();
        });

        it('leaves no listeners on the signal after close', async () => {
          await start();
          const { signal } = new AbortController();
          const tokenizer = await makeTokenizer(client, objectRequest('plain'), { abortSignal: signal });
          await tokenizer.close();
          assert.lengthOf(getEventListeners(signal, 'abort'), 0);
        });
      });

      describe('maxBufferSize', () => {
        it('rejects a token exceeding the limit, without consuming input', async () => {
          await start();
          const tokenizer = await makeTokenizer(client, objectRequest('plain'), { maxBufferSize: 1024 });
          assert.instanceOf(await getError(tokenizer.readToken(byteToken(1025))), BufferSizeError);
          assert.strictEqual(tokenizer.position, 0);
          assert.strictEqual(await tokenizer.readToken(byteToken(1024)), 1024);
          await tokenizer.close();
        });

        for (const maxBufferSize of [0, -1, 1.5, Number.NaN]) {
          it(`rejects ${maxBufferSize} without a request`, async () => {
            await start();
            const error = await getError(makeTokenizer(client, objectRequest('plain'), { maxBufferSize }));
            assert.instanceOf(error, RangeError);
            assert.lengthOf(server.requests, 0);
          });
        }
      });
    });
  }

  for (const key of ['stalled-start', 'stalled-start-checksum']) {
    it(`cancels the initialization of the chunked tokenizer while reading the response (${key})`, async () => {
      await start();
      const controller = new AbortController();
      const pending = getError(
        makeChunkedTokenizerFromS3(client, objectRequest(key), { abortSignal: controller.signal })
      );
      while (server.openResponses === 0) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      // Give the client time to receive the headers, and to start reading the body
      await new Promise(resolve => setTimeout(resolve, 50));
      controller.abort(reason);
      assert.strictEqual(await pending, reason);
      await downloadsStopped();
      assert.lengthOf(getEventListeners(controller.signal, 'abort'), 0, 'listeners');
    });
  }

  it('refuses a response larger than requested', async () => {
    await start({ ignoreRangeEnd: true });
    const error = await getError(makeChunkedTokenizerFromS3(client, objectRequest('plain')));
    assert.match((error as Error).message, /exceeds the \d+ bytes requested/);
    await downloadsStopped();
  });

  it('refuses a body larger than announced', async () => {
    await start();
    const s3: S3RequestClient = {
      send: async () => ({ ContentRange: 'bytes 0-4095/10000', Body: Readable.from([new Uint8Array(5000)]) })
    };
    const error = await getError(makeChunkedTokenizerFromS3(s3, objectRequest('plain')));
    assert.match((error as Error).message, /exceeds the 4096 bytes requested/);
  });

  it('rejects when aborted while the streaming tokenizer is created', async () => {
    await start();
    const controller = new AbortController();
    const body = Readable.from([new Uint8Array(10)]);
    // strtok3 looks up the file of a stream with a path
    Object.defineProperty(body, 'path', {
      get: () => {
        controller.abort(reason);
        return fileURLToPath(import.meta.url);
      }
    });
    const s3: S3RequestClient = {
      send: async command =>
        command.input.Range
          ? { ContentRange: 'bytes 0-0/10', Body: Readable.from([new Uint8Array(1)]) }
          : { ContentLength: 10, Body: body }
    };
    const error = await getError(
      makeStreamingTokenizerFromS3(s3, objectRequest('plain'), { abortSignal: controller.signal })
    );
    assert.strictEqual(error, reason);
    assert.isTrue(body.destroyed, 'body is released');
  });

  describe('chunk sizes', () => {
    it('are applied to the requests', async () => {
      await start();
      const tokenizer = await makeChunkedTokenizerFromS3(client, objectRequest('plain'), {
        initialChunkSize: 2000,
        minimumChunkSize: 500
      });
      await tokenizer.readBuffer(new Uint8Array(1), { position: 10_000 });
      await tokenizer.close();
      assert.deepEqual(
        server.requests.map(request => request.range),
        ['bytes=0-1999', 'bytes=10000-10499']
      );
    });

    it('are validated before sending a request', async () => {
      await start();
      for (const options of [{ initialChunkSize: 0 }, { minimumChunkSize: -1 }]) {
        assert.instanceOf(
          await getError(makeChunkedTokenizerFromS3(client, objectRequest('plain'), options)),
          RangeError
        );
      }
      assert.lengthOf(server.requests, 0);
    });
  });
});
