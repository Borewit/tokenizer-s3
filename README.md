[![Node.js CI](https://github.com/Borewit/tokenizer-s3/actions/workflows/nodejs-ci.yml/badge.svg?branch=master)](https://github.com/Borewit/tokenizer-s3/actions/workflows/nodejs-ci.yml)
[![CodeQL](https://github.com/Borewit/tokenizer-s3/actions/workflows/github-code-scanning/codeql/badge.svg?branch=master)](https://github.com/Borewit/tokenizer-s3/actions/workflows/github-code-scanning/codeql)
[![codecov](https://codecov.io/gh/Borewit/tokenizer-s3/branch/master/graph/badge.svg)](https://codecov.io/gh/Borewit/tokenizer-s3)
[![NPM version](https://img.shields.io/npm/v/@tokenizer/s3.svg)](https://npmjs.org/package/@tokenizer/s3)
[![npm downloads](https://img.shields.io/npm/dm/@tokenizer/s3.svg)](https://npmcharts.com/compare/@tokenizer/s3,@tokenizer/range?start=300)
[![Known Vulnerabilities](https://snyk.io/test/github/Borewit/tokenizer-s3/badge.svg?targetFile=package.json)](https://snyk.io/test/github/Borewit/tokenizer-s3?targetFile=package.json)

# @tokenizer/s3
Read objects from [Amazon S3](https://aws.amazon.com/s3/), and other storage with an S3-compatible API, as a [strtok3](https://github.com/Borewit/strtok3) tokenizer.
Use it to detect the type of a file with [file-type](https://github.com/sindresorhus/file-type),
or to read audio metadata with [music-metadata](https://github.com/Borewit/music-metadata), without downloading the entire file.

## Features

- **Random access**: request only the parts of the object which are needed.
- **Streaming**: read the object from start to end, without loading it entirely into memory.
- **S3-compatible storage**: you provide the S3 client, configured for your provider. See [S3-compatible services](#s3-compatible-services).
- **Cancellation and limits**: set a timeout, and protect against corrupt files. See [Options](#options).

## Installation

```shell
npm install @tokenizer/s3 @aws-sdk/client-s3
```

The S3 client of the AWS SDK is used for every provider, not only for Amazon S3.

## Sponsor
If you appreciate my work and want to support the development of open-source projects like [music-metadata](https://github.com/Borewit/music-metadata), [file-type](https://github.com/sindresorhus/file-type), and [listFix()](https://github.com/Borewit/listFix), consider becoming a sponsor or making a small contribution.
Your support helps sustain ongoing development and improvements.
[Become a sponsor to Borewit](https://github.com/sponsors/Borewit)

or

<a href="https://www.buymeacoffee.com/borewit" target="_blank"><img src="https://cdn.buymeacoffee.com/buttons/default-orange.png" alt="Buy me A coffee" height="41" width="174"></a>

## API documentation

### `makeChunkedTokenizerFromS3`

Initialize a tokenizer, with the option for random access, 
from an S3 client for use in extracting metadata from media files.

#### Function Signature

```ts
function makeChunkedTokenizerFromS3(s3: S3Client, objRequest: GetObjectRequest, options?: S3ChunkedTokenizerOptions): Promise<IRandomAccessTokenizer>
```
Reads from the S3 as a stream.

#### Parameters

- `s3` (`S3Client`):

  The S3 client used to make requests, configured with the region, credentials and endpoint of your provider.
  > [!NOTE]
  > To configure the credentials for Amazon S3, see [Configuration and credential file settings](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-files.html).

- `objRequest` (`GetObjectRequest`):

  The S3 object request containing details about the S3 object to fetch.
  This includes properties like the bucket name and object key.
  A `Range` is refused, see [Reading a part of an object](#reading-a-part-of-an-object).

- `options` (`S3ChunkedTokenizerOptions`, optional): see [Options](#options)

#### Returns

- `Promise<IRandomAccessTokenizer>`:

  A Promise that resolves to an instance of `IRandomAccessTokenizer`.
  This tokenizer can be used to extract metadata from the specified media file in the S3 object.
  It supports [random access](https://en.wikipedia.org/wiki/Random_access) reads. 

### `makeStreamingTokenizerFromS3`

Initialize a tokenizer from an S3 client for use in extracting metadata from media files.

#### Function Signature

```ts
function makeStreamingTokenizerFromS3(s3: S3Client, objRequest: GetObjectRequest, options?: S3TokenizerOptions): Promise<ITokenizer>
```
Reads from the S3 as a stream.

#### Parameters

- `s3` (`S3Client`):
  
  The S3 client used to make requests, configured with the region, credentials and endpoint of your provider.
  > [!NOTE]
  > To configure the credentials for Amazon S3, see [Configuration and credential file settings](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-files.html).
 
- `objRequest` (`GetObjectRequest`):
  
  The S3 object request containing details about the S3 object to fetch.
  This includes properties like the bucket name and object key.
  With a `Range`, only that part of the object is read, see [Reading a part of an object](#reading-a-part-of-an-object).

- `options` (`S3TokenizerOptions`, optional): see [Options](#options)

#### Returns
 
- `Promise<ITokenizer>`:
 
  A Promise that resolves to an instance of `ITokenizer`.
  This tokenizer can be used to extract metadata from the specified media file in the S3 object.

### Options

| Option | Tokenizer | Description |
| --- | --- | --- |
| `abortSignal` | both | [`AbortSignal`](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal) which cancels the initialization, pending reads and the download. Reads reject with the reason of the signal. |
| `maxBufferSize` | both | Maximum number of bytes allocated for a single token, or for looking ahead in a stream. A token exceeding it is rejected with a `BufferSizeError` of [strtok3](https://github.com/Borewit/strtok3). Unlimited by default. |
| `initialChunkSize` | chunked | Number of bytes requested to determine the size of the object, 4096 by default. |
| `minimumChunkSize` | chunked | Minimum number of bytes to request at once, 1024 by default. |

Use `AbortSignal.timeout()` to set a timeout, and `maxBufferSize` to protect against corrupt or malicious files announcing a huge token:

```js
const tokenizer = await makeChunkedTokenizerFromS3(s3, objRequest, {
  abortSignal: AbortSignal.timeout(10_000), // For the lifetime of the tokenizer
  maxBufferSize: 16 * 1024 * 1024
});
```

`maxBufferSize` does not limit the total memory used: the chunked tokenizer keeps the ranges it fetched until it is released,
and reading into your own buffer is not limited.

### Reading beyond the end

Both tokenizers reject a read beyond the end of the object with the `EndOfStreamError` of [strtok3](https://github.com/Borewit/strtok3).
Set `mayBeLess` to get the remaining bytes instead: `tokenizer.readBuffer(buffer, { mayBeLess: true })`.
The streaming tokenizer still rejects a read with a `position` beyond the end, as it cannot skip to that position.

### Object replaced while reading

The chunked tokenizer sends a request for each range it reads.
To prevent mixing the bytes of two versions of an object, every request after the first one sends the `ETag` of the first response as `If-Match`.
If the object was replaced in between, the read is rejected with the error `The S3 object changed while it was being read`, with the error of S3 as its `cause`.
A response with another `ETag` is rejected as well, in case the endpoint ignores `If-Match`.
When you specify a `VersionId` or `IfMatch` yourself, no condition is added.

### Reading a part of an object

To read a file embedded in an object, such as a track in an uncompressed archive, use a view of [strtok3](https://github.com/Borewit/strtok3) on the chunked tokenizer.
Only the ranges needed are requested from S3.

```js
import { createTokenizerView } from 'strtok3';
import { parseFromTokenizer } from 'music-metadata';

const tokenizer = await makeChunkedTokenizerFromS3(s3, objRequest);
try {
  tokenizer.setPosition(offset); // Start of the embedded file
  const view = createTokenizerView(tokenizer, length);
  const metadata = await parseFromTokenizer(view);
} finally {
  await tokenizer.close(); // Closing a view does not close the tokenizer
}
```

Positions in a view are relative to its start, and reading beyond its end is rejected.
A view shares the position of its tokenizer, so do not read from both at the same time.

To read a part from start to end, the streaming tokenizer also accepts a `Range`.
The `fileInfo.size` of the tokenizer is the size of that part:

```js
const tokenizer = await makeStreamingTokenizerFromS3(s3, { ...objRequest, Range: 'bytes=1000-1999' });
```

### Closing the tokenizer

Call `close()` when you are finished with a tokenizer, also when you did not read the entire object.
This stops the download and frees the connection of the S3 client.
The S3 client itself is not closed, so it can be used for other requests.

```js
const tokenizer = await makeStreamingTokenizerFromS3(s3, objRequest);
try {
  // Read from the tokenizer
} finally {
  await tokenizer.close();
}
```

## Compatibility

Module: version [0.3.0](https://github.com/Borewit/tokenizer-s3/releases/tag/v0.3.0) migrated from [CommonJS](https://en.wikipedia.org/wiki/CommonJS) to [pure ECMAScript Module (ESM)](https://gist.github.com/sindresorhus/a39789f98801d908bbc7ff3ecc99d99c).
The distributed JavaScript codebase is compliant with the [ECMAScript 2020 (11th Edition)](https://en.wikipedia.org/wiki/ECMAScript_version_history#11th_Edition_%E2%80%93_ECMAScript_2020) standard.

This module requires a [Node.js ≥ 20](https://nodejs.org/en/about/previous-releases) engine.
Browsers are not supported, as the response of the S3 client is read as a Node.js stream.

For TypeScript CommonJs backward compatibility, you can use [load-esm](https://github.com/Borewit/load-esm).

## S3-compatible services

The tokenizer never authenticates and never chooses an endpoint: it only issues ranged `GetObject` requests through the S3 client you pass in.
Services that expose an S3-compatible API can therefore be used by configuring an AWS SDK v3 client for that provider, for example Cloudflare R2:

```js
import { S3Client } from '@aws-sdk/client-s3';
import { makeChunkedTokenizerFromS3 } from '@tokenizer/s3';

const s3 = new S3Client({
  region: 'auto', // provider-specific
  endpoint: 'https://<account-id>.r2.cloudflarestorage.com',
  forcePathStyle: true,
  credentials: { accessKeyId: process.env.ACCESS_KEY_ID, secretAccessKey: process.env.SECRET_ACCESS_KEY }
});

const tokenizer = await makeChunkedTokenizerFromS3(s3, {
  Bucket: 'media',
  Key: 'track.mp3'
});
```

Cloudflare documents this client configuration for R2 in its [AWS SDK v3 example](https://developers.cloudflare.com/r2/examples/aws/aws-sdk-js-v3/).
That example shows SDK feasibility; it does not by itself establish this tokenizer's compatibility with a given provider.

Changes are tested with Amazon S3, and with these S3 servers, which validate the signature of requests:

| Server | Version |
| --- | --- |
| [VersityGW](https://github.com/versity/versitygw) | 1.12.0 |
| [RustFS](https://github.com/rustfs/rustfs) | 1.0.7 |

Hosted providers other than Amazon S3 are expected to work, but are not tested.

Verified behaviour:

| Behaviour | Status |
| --- | --- |
| Ranged `GET` returning `206` with `Content-Range` | Required; verified |
| Full `GET` without `Range` (streaming tokenizer) | Required; verified |
| `Content-Type` mapped to `fileInfo.mimeType` | Verified |
| `If-Match`, `If-None-Match` and `VersionId` | Forwarded unchanged from the caller's `GetObjectRequest`; verified |
| `If-Match` with the `ETag` of the first response | Verified; Amazon S3 with an unchanged object only |
| Path-style addressing via `forcePathStyle` | Verified |
| Virtual-host addressing | Verified with Amazon S3 only |
| Zero-byte objects | Verified; `fileInfo.size` is 0 |
| Endpoints that ignore `Range` | Streaming tokenizer without a `Range` only; verified with a test server |
| Browser/Workers response bodies | Not supported; a Node.js `Readable` body is required |

The Docker-backed suite runs with `yarn run test:integration:s3`, starts and removes its own containers, and skips when Docker is unavailable.
Set `S3_SERVER` to `versitygw` or `rustfs` to test a single server.
Set `S3_ENDPOINT`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` to run the same tests against an already running S3-compatible service instead;
the tests create and delete their own bucket.

Do not assume universal compatibility: record the provider, client version and addressing style when reporting behaviour on a specific service.

## Examples

### Determine S3 file type

Determine the file type of an S3 object, based on its content:
```js
import { fileTypeFromTokenizer } from 'file-type';
import { S3Client } from '@aws-sdk/client-s3';
import { makeChunkedTokenizerFromS3 } from '@tokenizer/s3';

// Initialize S3 client, which finds your AWS credentials itself
const s3 = new S3Client({ region: 'eu-west-2' });

// Initialize S3 tokenizer
const tokenizer = await makeChunkedTokenizerFromS3(s3, {
  Bucket: 'affectlab',
  Key: '1min_35sec.mp4'
});

try {
  // Figure out what kind of file it is
  const fileType = await fileTypeFromTokenizer(tokenizer);
  console.log(fileType);
} finally {
  await tokenizer.close();
}
```

See also [example at file-type](https://github.com/sindresorhus/file-type#filetypefromtokenizertokenizer).

### Reading audio metadata from S3

Retrieve the metadata of an audio file with [music-metadata](https://github.com/Borewit/music-metadata):
```js
import { makeChunkedTokenizerFromS3 } from '@tokenizer/s3';
import { S3Client } from '@aws-sdk/client-s3';
import { parseFromTokenizer } from 'music-metadata';

/**
 * Retrieve metadata from an S3 object
 * @param s3 S3 client
 * @param objRequest S3 object request
 * @param options `music-metadata` options
 * @return Metadata
 */
async function parseS3Object(s3, objRequest, options) {
  const tokenizer = await makeChunkedTokenizerFromS3(s3, objRequest);
  try {
    return await parseFromTokenizer(tokenizer, options);
  } finally {
    await tokenizer.close();
  }
}

const s3 = new S3Client({});

const metadata = await parseS3Object(s3, {
  Bucket: 'standing0media',
  Key: '01 Where The Highway Takes Me.mp3'
});

console.log(metadata);
```

A module implementation of this example can be found in [@music-metadata/s3](https://github.com/Borewit/music-metadata-s3).

## Dependencies

```mermaid
graph TD;
    S3("@tokenizer/s3")-->R("@tokenizer/range")
    S3-->S(strtok3)
    S3-. "peer dependency" .->AWS("@aws-sdk/client-s3")
    R-->S
    R-->D(debug)
    S-->TO("@tokenizer/token")
    style S3 fill:#FAA,stroke:#A44,color:#000
    style AWS fill:#CCC,stroke:#888,color:#000
    style D fill:#CCC,stroke:#888,color:#000
```

Direct dependencies and their roles (see [package.json](package.json) for versions):

| Dependency | Role |
| --- | --- |
| [@tokenizer/range](https://github.com/Borewit/tokenizer-range) | Random access, by requesting and caching ranges of the object. |
| [strtok3](https://github.com/Borewit/strtok3) | Tokenizer interfaces, and the tokenizer reading a stream. |
| [@aws-sdk/client-s3](https://github.com/aws/aws-sdk-js-v3/tree/main/clients/client-s3) | Sends the requests to S3. Peer dependency: you install it, and provide the client. |

## Licence

[MIT License](LICENSE.txt)
