/**
 * Generated media files, which can be distributed without license concerns
 */

const encoder = new TextEncoder();

function concat(...parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function uintBE(value: number, length: number): Uint8Array {
  const result = new Uint8Array(length);
  for (let i = length - 1, rest = value; i >= 0; --i, rest = Math.floor(rest / 256)) {
    result[i] = rest % 256;
  }
  return result;
}

/**
 * MP3 file with an ID3v2.3 tag at the start, and an ID3v1 tag at the end
 * @param title Title, stored in both tags
 * @param frameCount Number of silent MPEG frames of 1152 samples, 44.1 kHz, 128 kbit/s
 */
export function createMp3(title: string, frameCount: number): Uint8Array {
  const text = concat(new Uint8Array(1), encoder.encode(title));
  const titleFrame = concat(encoder.encode('TIT2'), uintBE(text.length, 4), new Uint8Array(2), text);
  const id3v2 = concat(encoder.encode('ID3'), new Uint8Array([3, 0, 0, 0, 0, 0, titleFrame.length]), titleFrame);

  const frameSize = 417;
  const frames = new Uint8Array(frameCount * frameSize);
  for (let offset = 0; offset < frames.length; offset += frameSize) {
    frames.set([0xff, 0xfb, 0x90, 0x00], offset);
  }

  const id3v1 = new Uint8Array(128);
  id3v1.set(encoder.encode(`TAG${title}`));
  return concat(id3v2, frames, id3v1);
}

/**
 * PDF document without pages
 */
export function createPdf(): Uint8Array {
  const header = '%PDF-1.4\n';
  const catalog = '1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj\n';
  const pages = '2 0 obj\n<</Type/Pages/Kids[]/Count 0>>\nendobj\n';
  const offsets = [header.length, header.length + catalog.length];
  const xref = `xref\n0 3\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  const trailer = `trailer\n<</Size 3/Root 1 0 R>>\nstartxref\n${offsets[1] + pages.length}\n%%EOF\n`;
  return encoder.encode(header + catalog + pages + xref + trailer);
}

function ebml(id: number, ...content: Uint8Array[]): Uint8Array {
  const payload = concat(...content);
  return concat(ebmlHeader(id, payload.length), payload);
}

function ebmlHeader(id: number, length: number): Uint8Array {
  const idLength = Math.ceil(id.toString(16).length / 2);
  // Size in 8 bytes, the first one being the length descriptor
  return concat(uintBE(id, idLength), new Uint8Array([0x01]), uintBE(length, 7));
}

function float64(value: number): Uint8Array {
  const result = new Uint8Array(8);
  new DataView(result.buffer).setFloat64(0, value);
  return result;
}

/**
 * File generated on demand, as it is too large to keep in memory
 */
export type LargeFile = Pick<Uint8Array, 'length' | 'subarray'>;

/**
 * Matroska file with the tags at the end. The index tells where they are, without it each cluster has to be visited.
 * @param title Title, stored in the tags after the last cluster
 * @param clusterCount Number of clusters
 * @param clusterSize Size of each cluster in bytes
 */
export function createLargeMatroska(title: string, clusterCount: number, clusterSize: number): LargeFile {
  const info = ebml(0x1549a966, ebml(0x2ad7b1, uintBE(1_000_000, 4)), ebml(0x4489, float64(60_000)));
  const tracks = ebml(
    0x1654ae6b,
    ebml(
      0xae,
      ebml(0xd7, uintBE(1, 1)),
      ebml(0x83, uintBE(2, 1)),
      ebml(0x86, encoder.encode('A_AC3')),
      ebml(0xe1, ebml(0xb5, float64(48_000)), ebml(0x9f, uintBE(6, 1)))
    )
  );
  const tags = ebml(
    0x1254c367,
    ebml(
      0x7373,
      ebml(0x63c0, ebml(0x68ca, uintBE(30, 1))),
      ebml(0x67c8, ebml(0x45a3, encoder.encode('TITLE')), ebml(0x4487, encoder.encode(title)))
    )
  );

  const createSeekHead = (tagsPosition: number) =>
    ebml(0x114d9b74, ebml(0x4dbb, ebml(0x53ab, uintBE(0x1254c367, 4)), ebml(0x53ac, uintBE(tagsPosition, 8))));

  // Positions in the index are relative to the content of the segment
  const clustersOffset = createSeekHead(0).length + info.length + tracks.length;
  const clustersLength = clusterCount * clusterSize;
  const segmentLength = clustersOffset + clustersLength + tags.length;
  const start = concat(
    ebml(0x1a45dfa3, ebml(0x4282, encoder.encode('matroska'))),
    ebmlHeader(0x18538067, segmentLength),
    createSeekHead(clustersOffset + clustersLength),
    info,
    tracks
  );
  const clusterHeader = ebmlHeader(0x1f43b675, clusterSize - ebmlHeader(0x1f43b675, 0).length);
  const tagsStart = start.length + clustersLength;

  return {
    length: tagsStart + tags.length,
    subarray(begin = 0, end = tagsStart + tags.length): Uint8Array {
      const result = new Uint8Array(end - begin);
      const copy = (part: Uint8Array, position: number) => {
        const from = Math.max(begin, position);
        const to = Math.min(end, position + part.length);
        if (from < to) {
          result.set(part.subarray(from - position, to - position), from - begin);
        }
      };
      copy(start, 0);
      copy(tags, tagsStart);
      const first = Math.max(0, Math.floor((begin - start.length) / clusterSize));
      for (let i = first; i < clusterCount && start.length + i * clusterSize < end; ++i) {
        copy(clusterHeader, start.length + i * clusterSize);
      }
      return result;
    }
  };
}
