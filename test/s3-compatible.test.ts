import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { type GetObjectRequest, S3Client } from '@aws-sdk/client-s3';
import { fileTypeFromTokenizer } from 'file-type';
import { parseFromTokenizer } from 'music-metadata';
import { afterAll, assert, beforeAll, describe, it } from 'vitest';
import { makeChunkedTokenizerFromS3, makeStreamingTokenizerFromS3 } from '../lib/index.js';
import type { S3RequestClient } from '../lib/s3-request.js';
import { createPatternData } from './fake-s3-client.js';
import { S3CompatibleServer } from './s3-compatible-server.js';

const key = 'audio/silence.wav';
const etag = '"abc123"';
const versionId = 'v1';
const fixturePath = join(dirname(fileURLToPath(import.meta.url)), 'fixture', 'silence.wav');

describe('S3-compatible endpoint (offline)', { timeout: 10000 }, () => {
  let server: S3CompatibleServer;
  let endpoint: string;
  let client: S3Client;
  let wav: Uint8Array;

  beforeAll(async () => {
    wav = new Uint8Array(await readFile(fixturePath));
    server = new S3CompatibleServer();
    server.addObject(key, { data: wav, contentType: 'audio/x-wav', etag, versionId });
    endpoint = await server.start();
    client = new S3Client({
      region: 'us-east-1',
      endpoint,
      forcePathStyle: true,
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' }
    });
  });

  afterAll(async () => {
    client.destroy();
    await server.stop();
  });

  function objectRequest(overrides: Partial<GetObjectRequest> = {}): GetObjectRequest {
    return { Bucket: server.bucket, Key: key, ...overrides };
  }

  it('reads file-info and detects the file type through the AWS SDK client', async () => {
    const tokenizer = await makeChunkedTokenizerFromS3(client, objectRequest());
    try {
      assert.strictEqual(tokenizer.fileInfo.mimeType, 'audio/x-wav', 'fileInfo.mimeType');
      assert.strictEqual(tokenizer.fileInfo.size, wav.length, 'fileInfo.size');

      const fileType = await fileTypeFromTokenizer(tokenizer);
      assert.strictEqual(fileType?.mime, 'audio/wav', 'fileType.mime');
    } finally {
      await tokenizer.close();
    }
  });

  it('parses metadata of a ranged read', async () => {
    const tokenizer = await makeChunkedTokenizerFromS3(client, objectRequest());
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

  it('reads a streamed object', async () => {
    const tokenizer = await makeStreamingTokenizerFromS3(client, objectRequest());
    try {
      assert.strictEqual(tokenizer.fileInfo.size, wav.length, 'fileInfo.size');
      const header = new Uint8Array(4);
      await tokenizer.readBuffer(header);
      assert.strictEqual(Buffer.from(header).toString('latin1'), 'RIFF', 'RIFF header');
    } finally {
      await tokenizer.close();
    }
  });

  it('forwards version and conditional headers to the endpoint', async () => {
    const tokenizer = await makeChunkedTokenizerFromS3(client, objectRequest({ VersionId: versionId, IfMatch: etag }));
    try {
      assert.strictEqual(tokenizer.fileInfo.size, wav.length, 'fileInfo.size');
      const request = server.requests[server.requests.length - 1];
      assert.strictEqual(request.versionId, versionId, 'versionId');
      assert.strictEqual(request.ifMatch, etag, 'if-match');
      assert.isDefined(request.range, 'range header');
    } finally {
      await tokenizer.close();
    }
  });

  describe('object replaced while reading', () => {
    const oldData = createPatternData(64 * 1024);
    const newData = oldData.map(value => 255 - value);

    async function readAfterReplacement(
      target: S3CompatibleServer,
      targetClient: S3Client,
      objectKey: string,
      overrides: Partial<GetObjectRequest> = {}
    ): Promise<unknown> {
      target.addObject(objectKey, { data: oldData, etag: '"old"', versionId: 'v1' });
      const tokenizer = await makeChunkedTokenizerFromS3(
        targetClient,
        { Bucket: target.bucket, Key: objectKey, ...overrides },
        { initialChunkSize: 1024 }
      );
      try {
        target.addObject(objectKey, { data: newData, etag: '"new"', versionId: 'v2' });
        const buffer = new Uint8Array(4);
        await tokenizer.readBuffer(buffer, { position: 30000 });
        return buffer;
      } catch (error) {
        return error;
      } finally {
        await tokenizer.close();
      }
    }

    function assertObjectChanged(result: unknown): void {
      assert.instanceOf(result, Error, 'read is rejected');
      assert.strictEqual((result as Error).message, 'The S3 object changed while it was being read');
    }

    it('rejects, and sends the ETag of the first response as If-Match', async () => {
      const first = server.requests.length;
      assertObjectChanged(await readAfterReplacement(server, client, 'replaced'));
      const requests = server.requests.slice(first);
      assert.isUndefined(requests[0].ifMatch, 'first request');
      assert.deepEqual(
        requests.slice(1).map(request => request.ifMatch),
        ['"old"'],
        'following requests'
      );
    });

    it('rejects when the endpoint ignores If-Match', async () => {
      const lenientServer = new S3CompatibleServer({ ignoreIfMatch: true });
      const lenientClient = new S3Client({
        region: 'us-east-1',
        endpoint: await lenientServer.start(),
        forcePathStyle: true,
        credentials: { accessKeyId: 'test', secretAccessKey: 'test' }
      });
      try {
        assertObjectChanged(await readAfterReplacement(lenientServer, lenientClient, 'replaced'));
      } finally {
        lenientClient.destroy();
        await lenientServer.stop();
      }
    });

    it('leaves the selection to the caller when a version is specified', async () => {
      const first = server.requests.length;
      const result = await readAfterReplacement(server, client, 'versioned', { VersionId: 'v2' }).catch(e => e);
      // The server keeps the latest version only: the version is passed on, without a condition added
      assert.deepEqual(
        server.requests.slice(first).map(request => [request.versionId, request.ifMatch]),
        [['v2', undefined]]
      );
      assert.instanceOf(result, Error, 'version v1 is not found');
    });

    it('does not use a weak ETag as condition', async () => {
      server.addObject('weak', { data: oldData, etag: 'W/"weak"' });
      const first = server.requests.length;
      const tokenizer = await makeChunkedTokenizerFromS3(
        client,
        { Bucket: server.bucket, Key: 'weak' },
        { initialChunkSize: 1024 }
      );
      try {
        const buffer = new Uint8Array(4);
        await tokenizer.readBuffer(buffer, { position: 30000 });
        assert.deepEqual([...buffer], [...oldData.subarray(30000, 30004)]);
        assert.isTrue(
          server.requests.slice(first).every(request => request.ifMatch === undefined),
          'no If-Match'
        );
      } finally {
        await tokenizer.close();
      }
    });

    it('pins the version when the streaming tokenizer has to request the size first', async () => {
      const inputs: GetObjectRequest[] = [];
      const s3: S3RequestClient = {
        send: async command => {
          inputs.push(command.input);
          const range = command.input.Range ? { ContentRange: `bytes 0-0/${oldData.length}` } : {};
          const data = command.input.Range ? oldData.subarray(0, 1) : oldData;
          return { ...range, ETag: '"old"', Body: Readable.from([data]) };
        }
      };
      const tokenizer = await makeStreamingTokenizerFromS3(s3, objectRequest());
      await tokenizer.close();
      assert.deepEqual(
        inputs.map(input => input.IfMatch),
        [undefined, '"old"', '"old"']
      );
    });
  });

  it('rejects a response which does not start at the requested position', async () => {
    const s3: S3RequestClient = {
      send: async command => {
        const [first, last] = (command.input.Range ?? '').replace('bytes=', '').split('-').map(Number);
        const shifted = first === 0 ? 0 : first - 1;
        const data = createPatternData(10000).subarray(shifted, last);
        return { ContentRange: `bytes ${shifted}-${last - 1}/10000`, Body: Readable.from([data]) };
      }
    };
    const tokenizer = await makeChunkedTokenizerFromS3(s3, objectRequest(), { initialChunkSize: 1024 });
    try {
      let error: unknown;
      try {
        await tokenizer.readBuffer(new Uint8Array(4), { position: 5000 });
      } catch (err) {
        error = err;
      }
      assert.instanceOf(error, Error, 'read is rejected');
      assert.match((error as Error).message, /does not start at the requested position 5000/);
    } finally {
      await tokenizer.close();
    }
  });

  for (const makeTokenizer of [makeChunkedTokenizerFromS3, makeStreamingTokenizerFromS3]) {
    describe(`empty object, ${makeTokenizer.name}`, () => {
      const objectRequest = { Bucket: 'test-bucket', Key: 'empty' };

      it('reports size 0 and the MIME-type, and has nothing to read', async () => {
        server.addObject('empty', { data: new Uint8Array(0), contentType: 'audio/mpeg' });
        const tokenizer = await makeTokenizer(client, objectRequest);
        try {
          assert.strictEqual(tokenizer.fileInfo.size, 0, 'fileInfo.size');
          assert.strictEqual(tokenizer.fileInfo.mimeType, 'audio/mpeg', 'fileInfo.mimeType');
          assert.strictEqual(await tokenizer.peekBuffer(new Uint8Array(1), { mayBeLess: true }), 0, 'bytes available');
          assert.isUndefined(await fileTypeFromTokenizer(tokenizer), 'file type');
        } finally {
          await tokenizer.close();
        }
      });

      it('accepts an endpoint answering with an empty body instead of an error', async () => {
        const s3: S3RequestClient = {
          send: async () => ({ ContentType: 'audio/mpeg', ContentLength: 0, Body: Readable.from([]) })
        };
        const tokenizer = await makeTokenizer(s3, objectRequest);
        assert.strictEqual(tokenizer.fileInfo.size, 0, 'fileInfo.size');
        await tokenizer.close();
      });

      it('passes on a rejection without an error', async () => {
        const s3: S3RequestClient = { send: () => Promise.reject(undefined) };
        const result = await makeTokenizer(s3, objectRequest).then(
          () => 'resolved',
          error => error
        );
        assert.isUndefined(result);
      });
    });
  }

  it('rejects when the range is refused, but the object is not empty', async () => {
    const invalidRange = Object.assign(new Error('Not satisfiable'), {
      name: 'InvalidRange',
      $metadata: { httpStatusCode: 416 }
    });
    const bodies: Readable[] = [];
    const s3: S3RequestClient = {
      send: async command => {
        if (command.input.Range) {
          throw invalidRange;
        }
        const body = Readable.from([new Uint8Array(10)]);
        bodies.push(body);
        return { ContentLength: 10, Body: body };
      }
    };
    let error: unknown;
    try {
      await makeChunkedTokenizerFromS3(s3, objectRequest());
    } catch (err) {
      error = err;
    }
    assert.strictEqual(error, invalidRange);
    assert.isTrue(
      bodies.every(body => body.destroyed),
      'body is released'
    );
  });

  it('supports an endpoint that ignores ranged requests for streaming only', async () => {
    const plainServer = new S3CompatibleServer({ ignoreRange: true });
    plainServer.addObject(key, { data: wav, contentType: 'audio/x-wav' });
    const plainEndpoint = await plainServer.start();
    const plainClient = new S3Client({
      region: 'us-east-1',
      endpoint: plainEndpoint,
      forcePathStyle: true,
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' }
    });
    try {
      let error: unknown;
      try {
        await makeChunkedTokenizerFromS3(plainClient, { Bucket: plainServer.bucket, Key: key });
      } catch (err) {
        error = err;
      }
      assert.instanceOf(error, Error, 'request is rejected');
      assert.match((error as Error).message, /Content range must be provided/);

      const tokenizer = await makeStreamingTokenizerFromS3(plainClient, { Bucket: plainServer.bucket, Key: key });
      assert.strictEqual(tokenizer.fileInfo.size, wav.length, 'fileInfo.size');
      assert.strictEqual((await fileTypeFromTokenizer(tokenizer))?.mime, 'audio/wav', 'fileType.mime');
      await tokenizer.close();
    } finally {
      plainClient.destroy();
      await plainServer.stop();
    }
  });
});
