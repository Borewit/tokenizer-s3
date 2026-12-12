import { type GetObjectRequest, S3Client } from '@aws-sdk/client-s3';
import { fromNodeProviderChain } from '@aws-sdk/credential-providers';
import { parseFromTokenizer as mmParseFromTokenizer } from 'music-metadata';
import { type ITokenizer, isRandomAccessTokenizer } from 'strtok3';
import { assert, describe, it } from 'vitest';
import { makeChunkedTokenizerFromS3, makeStreamingTokenizerFromS3 } from '../../lib/index.js';

const fileKeys = {
  sweetManLineMe:
    'Various Artists - 2008 - netBloc Vol 13 (color in a world of monochrome) {BSCOMP0013} [MP3-V0]/01 - Nils Hoffmann - Sweet Man Like Me.mp3',
  solidGround:
    'Various Artists - 2008 - netBloc Vol 13 (color in a world of monochrome) {BSCOMP0013} [MP3-V0]/02 - Poxfil - Solid Ground.mp3',
  hisenseTibet: 'movies/hisense-tibet-uhd.mkv'
};

const s3 = new S3Client({
  region: 'eu-west-2',
  credentials: fromNodeProviderChain()
});

/**
 * Helper function to create a tokenizer for S3 objects
 */
async function makeS3TestDataTokenizer(key: string, chunked: boolean): Promise<ITokenizer> {
  const objectRequest: GetObjectRequest = {
    Bucket: 'music-metadata',
    Key: key
  };

  if (chunked) {
    return makeChunkedTokenizerFromS3(s3, objectRequest);
  }
  return makeStreamingTokenizerFromS3(s3, objectRequest);
}

/**
 * Create a tokenizer, run the assertions and always release the tokenizer.
 */
async function withS3Tokenizer<T>(
  key: string,
  chunked: boolean,
  fn: (tokenizer: ITokenizer) => Promise<T>
): Promise<T> {
  const tokenizer = await makeS3TestDataTokenizer(key, chunked);
  try {
    return await fn(tokenizer);
  } finally {
    await tokenizer.close();
  }
}

/**
 * Compatibility with Amazon S3 itself, everything else is covered by the offline and Docker suites
 */
describe('Amazon S3', { timeout: 20000 }, () => {
  describe('initialize tokenizer.fileInfo', () => {
    async function checkFileInfo(chunked: boolean) {
      return withS3Tokenizer(fileKeys.sweetManLineMe, chunked, async tokenizer => {
        // Note that: Amazon S3 returns 'audio/mp3', however the correct MIME-type for MP3 is 'audio/mpeg'
        assert.strictEqual(tokenizer.fileInfo.mimeType, 'audio/mp3', 'tokenizer.fileInfo.mimeType');
        assert.strictEqual(tokenizer.fileInfo.size, 8405814, 'tokenizer.fileInfo.size');
      });
    }

    it('from chunked transfer', async () => {
      await checkFileInfo(true);
    });

    it('from stream', async () => {
      await checkFileInfo(false);
    });
  });

  describe('Read music-metadata on S3', () => {
    it('from 2.5 GB Matroska file', async () => {
      const metadata = await withS3Tokenizer(fileKeys.hisenseTibet, true, async tokenizer =>
        mmParseFromTokenizer(tokenizer, { mkvUseIndex: true })
      );
      assert.isDefined(metadata, 'determine file-type');
      assert.strictEqual(metadata.format.container, 'EBML/matroska', 'fileType.mime');
      assert.strictEqual(metadata.format.codec, 'AC3', 'metadata.format.codec');
      assert.strictEqual(metadata.format.sampleRate, 48000, 'metadata.format.sampleRate');
      const duration = metadata.format.duration;
      if (duration === undefined) {
        throw new Error('metadata.format.duration expected');
      }
      assert.approximately(duration, 215.68, 0.01, 'metadata.format.duration');
    });
  });

  for (const chunked of [true, false]) {
    it(`rejects a missing object, ${chunked ? 'chunked' : 'streaming'}`, async () => {
      let error: unknown;
      try {
        await withS3Tokenizer('does-not-exist', chunked, async () => undefined);
      } catch (err) {
        error = err;
      }
      // Without permission to list the bucket, S3 does not tell the object is missing
      assert.include(['NoSuchKey', 'AccessDenied'], (error as Error | undefined)?.name);
    });
  }

  it('Random-access-read', async () => {
    await withS3Tokenizer(fileKeys.solidGround, true, async tokenizer => {
      const fileSize = tokenizer.fileInfo.size;
      if (fileSize === undefined) {
        throw new Error('tokenizer.fileInfo.size expected');
      }
      assert.strictEqual(tokenizer.position, 0);
      if (!isRandomAccessTokenizer(tokenizer)) {
        throw new Error('Random access should be enabled');
      }
      const textDecoder = new TextDecoder('utf-8');
      const id3v1HeaderSize = 128;
      const id3v1Header = new Uint8Array(id3v1HeaderSize);
      await tokenizer.readBuffer(id3v1Header, { position: fileSize - id3v1HeaderSize });
      const id3v1Tag = textDecoder.decode(id3v1Header.subarray(0, 3));
      assert.strictEqual(id3v1Tag, 'TAG');
      assert.strictEqual(tokenizer.position, fileSize, 'Tokenizer position should be at the end of the file');
      tokenizer.setPosition(0);
      assert.strictEqual(tokenizer.position, 0, 'Tokenizer position should be at the beginning of the file');

      const id3v2Header = new Uint8Array(3);
      await tokenizer.readBuffer(id3v2Header);
      const id3v2Tag = textDecoder.decode(id3v2Header);
      assert.strictEqual(id3v2Tag, 'ID3', 'Read start tag of ID3v2 header at the beginning of the file');
    });
  });
});
