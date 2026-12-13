import { type GetObjectRequest, S3Client } from '@aws-sdk/client-s3';
import type { ITokenizer } from 'strtok3';
import { afterEach, assert, describe, it } from 'vitest';
import { makeChunkedTokenizerFromS3, makeStreamingTokenizerFromS3 } from '../lib/index.js';
import type { S3RequestClient } from '../lib/s3-request.js';
import { S3CompatibleServer } from './s3-compatible-server.js';

// Large enough to keep the connection occupied as long as the body is not read
const size = 16 * 1024 * 1024;
const maxSockets = 2;
const repeat = 3 * maxSockets;

// Without a free connection, the client waits until this timeout
describe('Release S3 connections', { timeout: 5000 }, () => {
  let server: S3CompatibleServer;
  let client: S3Client;

  async function start(ignoreRange = false) {
    server = new S3CompatibleServer({ ignoreRange });
    const data = new Uint8Array(size);
    server.addObject('plain', { data });
    // The SDK wraps the body of a response with a checksum in another stream
    server.addObject('checksum', { data, headers: { 'x-amz-checksum-crc32': 'AAAAAA==' } });
    client = new S3Client({
      region: 'us-east-1',
      endpoint: await server.start(),
      forcePathStyle: true,
      maxAttempts: 1,
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      requestHandler: { httpAgent: { keepAlive: true, maxSockets } }
    });
  }

  afterEach(async () => {
    client.destroy();
    await server.stop();
  });

  function objectRequest(key: string): GetObjectRequest {
    return { Bucket: server.bucket, Key: key };
  }

  const factories: [string, (s3: S3RequestClient, objRequest: GetObjectRequest) => Promise<ITokenizer>][] = [
    ['makeStreamingTokenizerFromS3', makeStreamingTokenizerFromS3],
    ['makeChunkedTokenizerFromS3', makeChunkedTokenizerFromS3]
  ];

  for (const [name, makeTokenizer] of factories) {
    describe(name, () => {
      for (const key of ['plain', 'checksum']) {
        for (const method of ['close', 'abort'] as const) {
          it(`after ${method}() on a partly read object (${key})`, async () => {
            await start();
            for (let i = 0; i < repeat; i++) {
              const tokenizer = await makeTokenizer(client, objectRequest(key));
              await tokenizer.readBuffer(new Uint8Array(16));
              await tokenizer[method]();
            }
          });
        }

        it(`when initialization fails (${key})`, async () => {
          await start(true);
          for (let i = 0; i < repeat; i++) {
            let error: unknown;
            try {
              // The chunked tokenizer requests a range itself
              const Range = makeTokenizer === makeStreamingTokenizerFromS3 ? 'bytes=0-99' : undefined;
              await makeTokenizer(client, { ...objectRequest(key), Range });
            } catch (err) {
              error = err;
            }
            assert.instanceOf(error, Error);
            assert.match((error as Error).message, /Content range must be provided|did not return the requested range/);
          }
        });
      }

      it('does not affect another tokenizer using the same client', async () => {
        await start();
        const first = await makeTokenizer(client, objectRequest('plain'));
        const second = await makeTokenizer(client, objectRequest('plain'));
        await first.close();
        const length = 1024 * 1024;
        assert.strictEqual(await second.readBuffer(new Uint8Array(length)), length);
        await second.close();
      });
    });
  }

  it('reuses the connection for sequential ranged reads', async () => {
    await start();
    const tokenizer = await makeChunkedTokenizerFromS3(client, objectRequest('plain'));
    for (let i = 1; i <= 10; i++) {
      await tokenizer.readBuffer(new Uint8Array(16), { position: i * 100_000 });
    }
    await tokenizer.close();
    assert.lengthOf(server.requests, 11, 'number of requests');
    assert.isAtMost(server.connectionCount, maxSockets, 'number of connections');
  });

  it('can close a streaming tokenizer after reading the entire object, and more than once', async () => {
    await start();
    const tokenizer = await makeStreamingTokenizerFromS3(client, objectRequest('plain'));
    assert.strictEqual(await tokenizer.readBuffer(new Uint8Array(size)), size);
    await tokenizer.close();
    await tokenizer.close();
  });
});
