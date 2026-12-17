// Checksum verification for the files build.mjs downloads from nodejs.org.
//
// Oracle: the SHA-256 manifest (SHASUMS256.txt) published beside each Node
// release. A downloaded file is used only when its digest equals the
// manifest entry that names it. Every failure throws (manifest unreachable,
// entry missing, line malformed, digest different), so callers fail closed
// and never write or extract an unverified file.

import { createHash } from 'node:crypto';

// Response-size bounds, enforced while streaming: the checksum below
// protects authenticity, not resource consumption, so a response is
// never buffered whole before its size is judged. The manifest for a
// Node release is a few hundred KiB of digest lines; 4 MiB leaves ample
// headroom. The artifacts are the headers archive (single-digit MiB)
// and the Windows node.lib (tens of MiB); 256 MiB leaves generous
// headroom for future releases while still bounding a runaway response.
export const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
export const MAX_ARTIFACT_BYTES = 256 * 1024 * 1024;

// Reads a response body under `maxBytes`, cancelling the stream as soon
// as it crosses the limit. A declared Content-Length over the limit is
// rejected without reading. Responses without a web stream (a stubbed
// fetch in tests) fall back to their buffered reader, still judged
// against the same limit before any use.
const readBounded = async (response, maxBytes, label) => {
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(`${label} exceeded ${maxBytes} bytes`);
  }
  const reader = response.body?.getReader?.();
  if (!reader) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) throw new Error(`${label} exceeded ${maxBytes} bytes`);
    return buffer;
  }
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`${label} exceeded ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, size);
};

export const parseShasums256 = (text) => {
  const entries = new Map();
  const lines = String(text)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) throw new Error('SHASUMS256.txt is empty');
  for (const line of lines) {
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (!match) throw new Error(`SHASUMS256.txt is malformed: cannot parse line ${JSON.stringify(line)}`);
    const [, digest, filename] = match;
    if (entries.has(filename)) throw new Error(`SHASUMS256.txt is malformed: duplicate entry for ${filename}`);
    entries.set(filename, digest);
  }
  return entries;
};

// Fetches `${dist}SHASUMS256.txt` and `${dist}${filename}` and returns the
// artifact bytes only after the digest check passes. `dist` ends with a
// slash, e.g. https://nodejs.org/dist/v22.0.0/; `filename` is the manifest
// entry name, e.g. node-v22.0.0-headers.tar.gz or win-x64/node.lib.
export const downloadVerified = async ({ dist, filename, fetchImpl = fetch }) => {
  const manifestUrl = `${dist}SHASUMS256.txt`;
  const manifestResponse = await fetchImpl(manifestUrl);
  if (!manifestResponse.ok) {
    throw new Error(`failed to download ${manifestUrl}: ${manifestResponse.status} ${manifestResponse.statusText}`);
  }
  const entries = parseShasums256((await readBounded(manifestResponse, MAX_MANIFEST_BYTES, 'SHASUMS256.txt')).toString('utf8'));
  const expected = entries.get(filename);
  if (!expected) throw new Error(`SHASUMS256.txt has no entry for ${filename}; refusing an unverified download`);
  const url = `${dist}${filename}`;
  const response = await fetchImpl(url);
  if (!response.ok) throw new Error(`failed to download ${url}: ${response.status} ${response.statusText}`);
  const bytes = await readBounded(response, MAX_ARTIFACT_BYTES, filename);
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expected) {
    throw new Error(`checksum mismatch for ${filename}: SHASUMS256.txt lists ${expected}, the download hashes to ${actual}`);
  }
  return bytes;
};
