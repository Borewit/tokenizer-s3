import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  PutObjectCommand,
  S3Client
} from '@aws-sdk/client-s3';
import { fileTypeFromTokenizer } from 'file-type';
import { parseFromTokenizer } from 'music-metadata';
import type { ITokenizer } from 'strtok3';
import { afterAll, assert, beforeAll, describe, it } from 'vitest';
import { makeChunkedTokenizerFromS3, makeStreamingTokenizerFromS3 } from '../../lib/index.js';
import { getServerNames, isS3ServerAvailable, type S3TestEnvironment, startS3Server } from './s3-server.js';

const fixturePath = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixture', 'silence.wav');
const bucket = `tokenizer-s3-${process.pid}`;
const key = 'audio/silence.wav';

async function getError(promise: Promise<ITokenizer>): Promise<Error> {
  let tokenizer: ITokenizer;
  try {
    tokenizer = await promise;
  } catch (error) {
    return error as Error;
  }
  await tokenizer.close();
  throw new Error('Expected a rejection');
}

// For the tests and, as hooks do not inherit it, for the hooks: starting a server includes downloading its image
const timeout = 120_000;

const available = await isS3ServerAvailable();
if (!available) {
  console.warn('Skipping Docker S3 tests: Docker is not available and S3_ENDPOINT is not set');
}

for (const serverName of getServerNames()) {
  describe.skipIf(!available)(`S3-compatible endpoint: ${serverName}`, { timeout }, () => {
    let environment: S3TestEnvironment | undefined;
    let client: S3Client;
    let wav: Uint8Array;

    function createClient(secretAccessKey: string): S3Client {
      if (!environment) {
        throw new Error('S3 server is not started');
      }
      const { endpoint, credentials } = environment;
      return new S3Client({
        region: 'us-east-1',
        endpoint,
        forcePathStyle: true,
        credentials: { accessKeyId: credentials.accessKeyId, secretAccessKey }
      });
    }

    beforeAll(async () => {
      environment = await startS3Server(serverName);

      wav = new Uint8Array(await readFile(fixturePath));
      client = createClient(environment.credentials.secretAccessKey);

      try {
        await client.send(new CreateBucketCommand({ Bucket: bucket }));
      } catch (error) {
        const code = (error as Error).name;
        if (code !== 'BucketAlreadyOwnedByYou' && code !== 'BucketAlreadyExists') {
          throw error;
        }
      }

      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: wav,
          ContentType: 'audio/x-wav'
        })
      );
    }, timeout);

    afterAll(async () => {
      if (!environment) {
        return;
      }
      if (client) {
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })).catch(() => undefined);
        await client.send(new DeleteBucketCommand({ Bucket: bucket })).catch(() => undefined);
        client.destroy();
      }
      await environment.stop();
    }, timeout);

    it('initializes a chunked tokenizer with the object size and MIME-type', async () => {
      const tokenizer = await makeChunkedTokenizerFromS3(client, { Bucket: bucket, Key: key });
      try {
        assert.strictEqual(tokenizer.fileInfo.size, wav.length, 'fileInfo.size');
        assert.strictEqual(tokenizer.fileInfo.mimeType, 'audio/x-wav', 'fileInfo.mimeType');
        assert.isTrue(tokenizer.supportsRandomAccess(), 'supportsRandomAccess');
      } finally {
        await tokenizer.close();
      }
    });

    it('detects the file type from a ranged read', async () => {
      const tokenizer = await makeChunkedTokenizerFromS3(client, { Bucket: bucket, Key: key });
      const fileType = await fileTypeFromTokenizer(tokenizer);
      assert.strictEqual(fileType?.mime, 'audio/wav', 'fileType.mime');
    });

    it('parses metadata from a ranged read', async () => {
      const tokenizer = await makeChunkedTokenizerFromS3(client, { Bucket: bucket, Key: key });
      try {
        const metadata = await parseFromTokenizer(tokenizer);
        assert.strictEqual(metadata.format.container, 'WAVE', 'format.container');
        assert.strictEqual(metadata.format.sampleRate, 8000, 'format.sampleRate');
        assert.strictEqual(metadata.format.numberOfChannels, 1, 'format.numberOfChannels');
        assert.approximately(metadata.format.duration ?? 0, 1, 0.01, 'format.duration');
      } finally {
        await tokenizer.close();
      }
    });

    it('reads random-access ranges beyond the initial chunk', async () => {
      const tokenizer = await makeChunkedTokenizerFromS3(client, { Bucket: bucket, Key: key });
      try {
        const start = wav.length - 12;
        const tail = new Uint8Array(12);
        await tokenizer.readBuffer(tail, { position: start });
        assert.deepEqual(Array.from(tail), Array.from(wav.subarray(start)), 'tail bytes');
        assert.strictEqual(tokenizer.position, wav.length, 'tokenizer position');
      } finally {
        await tokenizer.close();
      }
    });

    it('reads a streamed object', async () => {
      const tokenizer = await makeStreamingTokenizerFromS3(client, { Bucket: bucket, Key: key });
      try {
        assert.strictEqual(tokenizer.fileInfo.size, wav.length, 'fileInfo.size');
        const header = new Uint8Array(12);
        await tokenizer.readBuffer(header);
        assert.deepEqual(Array.from(header), Array.from(wav.subarray(0, 12)), 'RIFF header');
      } finally {
        await tokenizer.close();
      }
    });

    it('reads a part of a streamed object', async () => {
      const tokenizer = await makeStreamingTokenizerFromS3(client, { Bucket: bucket, Key: key, Range: 'bytes=8-11' });
      try {
        assert.strictEqual(tokenizer.fileInfo.size, 4, 'fileInfo.size');
        const part = new Uint8Array(4);
        await tokenizer.readBuffer(part);
        assert.strictEqual(new TextDecoder().decode(part), 'WAVE');
      } finally {
        await tokenizer.close();
      }
    });

    it('rejects reading an object replaced after the first request', async () => {
      const object = { Bucket: bucket, Key: 'replaced.bin' };
      const data = new Uint8Array(64 * 1024).map((_, i) => i % 251);
      await client.send(new PutObjectCommand({ ...object, Body: data }));
      try {
        const tokenizer = await makeChunkedTokenizerFromS3(client, object, { initialChunkSize: 1024 });
        try {
          await client.send(new PutObjectCommand({ ...object, Body: data.map(value => 255 - value) }));
          const error = await tokenizer.readBuffer(new Uint8Array(4), { position: 30000 }).then(
            () => undefined,
            (err: unknown) => err as Error
          );
          assert.strictEqual(error?.message, 'The S3 object changed while it was being read');
          assert.strictEqual((error?.cause as Error | undefined)?.name, 'PreconditionFailed', 'cause');
        } finally {
          await tokenizer.close();
        }
      } finally {
        await client.send(new DeleteObjectCommand(object));
      }
    });

    for (const makeTokenizer of [makeChunkedTokenizerFromS3, makeStreamingTokenizerFromS3]) {
      it(`reads an empty object, ${makeTokenizer.name}`, async () => {
        const object = { Bucket: bucket, Key: 'empty' };
        await client.send(new PutObjectCommand({ ...object, Body: new Uint8Array(0), ContentType: 'audio/x-wav' }));
        try {
          const tokenizer = await makeTokenizer(client, object);
          assert.strictEqual(tokenizer.fileInfo.size, 0, 'fileInfo.size');
          assert.strictEqual(tokenizer.fileInfo.mimeType, 'audio/x-wav', 'fileInfo.mimeType');
          await tokenizer.close();
        } finally {
          await client.send(new DeleteObjectCommand(object));
        }
      });

      describe(`errors of ${makeTokenizer.name}`, () => {
        it('rejects a missing object', async () => {
          const error = await getError(makeTokenizer(client, { Bucket: bucket, Key: 'audio/missing.wav' }));
          assert.strictEqual(error.name, 'NoSuchKey');
        });

        it('rejects a wrong secret', async () => {
          const unauthorized = createClient('not-the-secret');
          try {
            const error = await getError(makeTokenizer(unauthorized, { Bucket: bucket, Key: key }));
            assert.strictEqual(error.name, 'SignatureDoesNotMatch');
          } finally {
            unauthorized.destroy();
          }
        });
      });
    }
  });
}
