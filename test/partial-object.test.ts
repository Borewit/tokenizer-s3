import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { type GetObjectRequest, S3Client } from '@aws-sdk/client-s3';
import { fileTypeFromTokenizer } from 'file-type';
import { parseFromTokenizer } from 'music-metadata';
import { createTokenizerView, EndOfStreamError, TokenizerBoundaryError } from 'strtok3';
import { afterEach, assert, describe, it } from 'vitest';
import { makeChunkedTokenizerFromS3, makeStreamingTokenizerFromS3 } from '../lib/index.js';
import type { S3RequestClient } from '../lib/s3-request.js';
import { createPatternData } from './fake-s3-client.js';
import { S3CompatibleServer, type S3CompatibleServerOptions } from './s3-compatible-server.js';

const size = 4 * 1024 * 1024;
const wavOffset = 1_000_000;
const fixturePath = join(dirname(fileURLToPath(import.meta.url)), 'fixture', 'silence.wav');

async function getError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('Expected a rejection');
}

describe('Part of an object', () => {
  let server: S3CompatibleServer;
  let client: S3Client | undefined;
  let data: Uint8Array;
  let wav: Uint8Array;

  async function start(options?: S3CompatibleServerOptions): Promise<S3Client> {
    wav = new Uint8Array(await readFile(fixturePath));
    // An object with another file embedded, such as an uncompressed archive
    data = createPatternData(size);
    data.set(wav, wavOffset);
    server = new S3CompatibleServer(options);
    server.addObject('archive', { data, contentType: 'application/x-tar' });
    client = new S3Client({
      region: 'us-east-1',
      endpoint: await server.start(),
      forcePathStyle: true,
      maxAttempts: 1,
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' }
    });
    return client;
  }

  afterEach(async () => {
    if (client) {
      client.destroy();
      await server.stop();
      client = undefined;
    }
  });

  function objectRequest(Range?: string): GetObjectRequest {
    return { Bucket: server.bucket, Key: 'archive', Range };
  }

  describe('makeStreamingTokenizerFromS3 with a Range', () => {
    const ranges: [string, number, number][] = [
      ['bytes=1000-1999', 1000, 2000],
      [`bytes=${size - 500}-`, size - 500, size],
      ['bytes=-500', size - 500, size],
      [`bytes=${size - 500}-${size + 500}`, size - 500, size]
    ];
    for (const [range, first, end] of ranges) {
      it(`reads ${range}, and reports its size`, async () => {
        const s3 = await start();
        const tokenizer = await makeStreamingTokenizerFromS3(s3, objectRequest(range));
        try {
          assert.strictEqual(tokenizer.fileInfo.size, end - first, 'fileInfo.size');
          assert.strictEqual(tokenizer.fileInfo.mimeType, 'application/x-tar', 'fileInfo.mimeType');
          assert.strictEqual(tokenizer.position, 0, 'position');
          const buffer = new Uint8Array(end - first);
          await tokenizer.readBuffer(buffer);
          assert.deepEqual(buffer, data.slice(first, end));
          assert.instanceOf(await getError(tokenizer.readBuffer(new Uint8Array(1))), EndOfStreamError);
        } finally {
          await tokenizer.close();
        }
        assert.deepEqual(
          server.requests.map(request => request.range),
          [range],
          'requests'
        );
      });
    }

    it('rejects when the endpoint ignores the range', async () => {
      const s3 = await start({ ignoreRange: true });
      const error = await getError(makeStreamingTokenizerFromS3(s3, objectRequest('bytes=1000-1999')));
      assert.match(error.message, /did not return the requested range/);
      while (server.openResponses > 0) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    });
  });

  describe('makeStreamingTokenizerFromS3 with a different range returned', () => {
    const responses: [string, string, boolean][] = [
      ['bytes=10-19', 'bytes 10-19/100', true],
      ['bytes=10-19', 'bytes 10-19/*', true],
      ['bytes=90-199', 'bytes 90-99/100', true],
      ['bytes=90-', 'bytes 90-99/100', true],
      ['bytes=-10', 'bytes 90-99/100', true],
      ['bytes=-200', 'bytes 0-99/100', true],
      ['bytes=10-19', 'bytes 10-99/100', false],
      ['bytes=10-19', 'bytes 0-9/100', false],
      ['bytes=10-19', 'bytes 10-14/100', false],
      ['bytes=90-', 'bytes 90-94/100', false],
      ['bytes=-10', 'bytes 0-9/100', false],
      ['bytes=-10', 'bytes 80-99/100', false],
      // The end is before the start
      ['bytes=90-', 'bytes 90-80/81', false],
      // Without the size of the object, it is unknown if the range ends at the end of the object
      ['bytes=90-', 'bytes 90-94/*', false],
      ['bytes=10-19', 'bytes 10-14/*', false],
      ['bytes=-10', 'bytes 0-4/*', false]
    ];
    for (const [Range, ContentRange, accepted] of responses) {
      it(`${accepted ? 'accepts' : 'rejects'} ${ContentRange} for ${Range}`, async () => {
        const body = Readable.from([new Uint8Array(1)]);
        const s3: S3RequestClient = { send: async () => ({ ContentRange, Body: body }) };
        const pending = makeStreamingTokenizerFromS3(s3, { Bucket: 'bucket', Key: 'key', Range });
        if (accepted) {
          await (await pending).close();
        } else {
          assert.match((await getError(pending)).message, /did not return the requested range/);
        }
        assert.isTrue(body.destroyed, 'body is released');
      });
    }
  });

  describe('makeChunkedTokenizerFromS3', () => {
    it('refuses a Range, without a request', async () => {
      const s3 = await start();
      const error = await getError(makeChunkedTokenizerFromS3(s3, objectRequest('bytes=1000-1999')));
      assert.match(error.message, /createTokenizerView/);
      assert.lengthOf(server.requests, 0);
    });

    it('reads an embedded file with a view, without downloading the rest', async () => {
      const s3 = await start();
      const tokenizer = await makeChunkedTokenizerFromS3(s3, objectRequest());
      try {
        tokenizer.setPosition(wavOffset);
        const fileType = await fileTypeFromTokenizer(createTokenizerView(tokenizer, wav.length));
        assert.strictEqual(fileType?.mime, 'audio/wav', 'file type');

        tokenizer.setPosition(wavOffset);
        const view = createTokenizerView(tokenizer, wav.length);
        const metadata = await parseFromTokenizer(view);
        assert.strictEqual(metadata.format.container, 'WAVE', 'container');
        assert.approximately(metadata.format.duration ?? 0, 1, 0.01, 'duration');
        await view.close();

        // Closing a view leaves the tokenizer open
        const buffer = new Uint8Array(16);
        await tokenizer.readBuffer(buffer, { position: 100 });
        assert.deepEqual(buffer, data.slice(100, 116));
      } finally {
        await tokenizer.close();
      }
      const bytesRequested = server.requests
        .map(request => /^bytes=(\d+)-(\d+)$/.exec(request.range ?? '') ?? assert.fail(`range ${request.range}`))
        .reduce((sum, [, first, last]) => sum + Number(last) - Number(first) + 1, 0);
      assert.isBelow(bytesRequested, 2 * wav.length, 'bytes requested');
    });

    it('refuses to read beyond the end of a view', async () => {
      const s3 = await start();
      const tokenizer = await makeChunkedTokenizerFromS3(s3, objectRequest());
      try {
        tokenizer.setPosition(wavOffset);
        const view = createTokenizerView(tokenizer, 100);
        assert.instanceOf(await getError(view.readBuffer(new Uint8Array(101))), TokenizerBoundaryError);
      } finally {
        await tokenizer.close();
      }
    });
  });
});
