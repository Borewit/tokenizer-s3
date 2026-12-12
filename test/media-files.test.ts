import { S3Client } from '@aws-sdk/client-s3';
import { fileTypeFromTokenizer } from 'file-type';
import { type IOptions, parseFromTokenizer } from 'music-metadata';
import type { IRandomAccessTokenizer } from 'strtok3';
import { afterAll, assert, beforeAll, beforeEach, describe, it } from 'vitest';
import { makeChunkedTokenizerFromS3 } from '../lib/index.js';
import { createLargeMatroska, createMp3, createPdf } from './media-fixtures.js';
import { S3CompatibleServer } from './s3-compatible-server.js';

describe('Media files', () => {
  const server = new S3CompatibleServer();
  let client: S3Client;

  const mp3 = createMp3('Silence', 1000);
  const pdf = createPdf();
  const largeMatroska = createLargeMatroska('Emptiness', 1000, 3_000_000);

  beforeAll(async () => {
    server.addObject('silence.mp3', { data: mp3, contentType: 'audio/mpeg' });
    server.addObject('empty.pdf', { data: pdf, contentType: 'application/pdf' });
    server.addObject('large.mkv', { data: largeMatroska, contentType: 'video/matroska' });
    client = new S3Client({
      region: 'us-east-1',
      endpoint: await server.start(),
      forcePathStyle: true,
      maxAttempts: 1,
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' }
    });
  });

  beforeEach(() => {
    server.requests.length = 0;
    server.bytesSent = 0;
  });

  afterAll(async () => {
    client.destroy();
    await server.stop();
  });

  async function withTokenizer<T>(key: string, read: (tokenizer: IRandomAccessTokenizer) => Promise<T>): Promise<T> {
    const tokenizer = await makeChunkedTokenizerFromS3(client, { Bucket: server.bucket, Key: key });
    try {
      return await read(tokenizer);
    } finally {
      await tokenizer.close();
    }
  }

  async function getMimeType(key: string): Promise<string | undefined> {
    return (await withTokenizer(key, tokenizer => fileTypeFromTokenizer(tokenizer)))?.mime;
  }

  async function getMetadata(key: string, options?: IOptions) {
    return withTokenizer(key, tokenizer => parseFromTokenizer(tokenizer, options));
  }

  describe('MP3 with tags at the start and at the end', () => {
    it('detects the file type', async () => {
      assert.strictEqual(await getMimeType('silence.mp3'), 'audio/mpeg');
    });

    it('reads both tags', async () => {
      const { format, native } = await getMetadata('silence.mp3');
      assert.strictEqual(format.container, 'MPEG', 'container');
      assert.strictEqual(format.sampleRate, 44100, 'sampleRate');
      assert.sameMembers(format.tagTypes ?? [], ['ID3v2.3', 'ID3v1'], 'tagTypes');
      for (const [type, id] of [
        ['ID3v2.3', 'TIT2'],
        ['ID3v1', 'title']
      ]) {
        assert.strictEqual(native[type].find(tag => tag.id === id)?.value, 'Silence', type);
      }
    });
  });

  it('detects a PDF smaller than the first chunk', async () => {
    assert.isBelow(pdf.length, 4096);
    assert.strictEqual(await getMimeType('empty.pdf'), 'application/pdf');
    assert.isAtMost(server.requests.length, 2, 'requests');
  });

  describe('Matroska file of 3 GB', () => {
    it('detects the file type', async () => {
      assert.isAbove(largeMatroska.length, 3_000_000_000);
      assert.strictEqual(await getMimeType('large.mkv'), 'video/matroska');
      assert.isBelow(server.bytesSent, 16 * 1024, 'bytes sent');
    });

    it('reads the tags at the end, using the index', async () => {
      const { format, common } = await getMetadata('large.mkv', { mkvUseIndex: true });
      assert.strictEqual(format.container, 'EBML/matroska', 'container');
      assert.strictEqual(format.codec, 'AC3', 'codec');
      assert.strictEqual(format.sampleRate, 48000, 'sampleRate');
      assert.strictEqual(format.duration, 60, 'duration');
      assert.strictEqual(common.title, 'Emptiness', 'title');
      assert.isAtMost(server.requests.length, 5, 'requests');
      assert.isBelow(server.bytesSent, 16 * 1024, 'bytes sent');
    });
  });
});
