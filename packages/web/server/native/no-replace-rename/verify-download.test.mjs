import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { downloadVerified, MAX_ARTIFACT_BYTES, MAX_MANIFEST_BYTES, parseShasums256 } from './verify-download.mjs';

// Oracle: Node's published SHASUMS256.txt for a release. The digests in
// these tests are computed from the fixture bytes with node:crypto, the
// same algorithm sha256sum and Node's manifest use, so a fixture passes
// exactly when its bytes hash to the manifest entry that names it.

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

const manifestFor = (entries) => entries.map(([digest, name]) => `${digest}  ${name}`).join('\n') + '\n';

const fakeFetch = (routes) => async (url) => {
  const body = routes[String(url)];
  if (body === undefined) return { ok: false, status: 404, statusText: 'Not Found', arrayBuffer: async () => new ArrayBuffer(0), text: async () => '' };
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    text: async () => new TextDecoder().decode(bytes),
  };
};

const DIST = 'https://nodejs.org/dist/v99.0.0/';
const HEADERS = 'node-v99.0.0-headers.tar.gz';
const WIN_LIB = 'win-x64/node.lib';

test('parseShasums256 reads plain and binary-marked entries', () => {
  const a = 'a'.repeat(64);
  const b = 'b'.repeat(64);
  const sums = parseShasums256(`${a}  node.tar.gz\n${b} *win-x64/node.lib\n`);
  expect(sums.get('node.tar.gz')).toBe(a);
  expect(sums.get('win-x64/node.lib')).toBe(b);
});

test('parseShasums256 rejects a malformed line instead of skipping it', () => {
  expect(() => parseShasums256(`${'a'.repeat(64)}  node.tar.gz\nnot-a-digest  other.tar.gz\n`)).toThrow(/malformed/);
  expect(() => parseShasums256('')).toThrow(/empty/);
});

test('downloadVerified returns the headers tarball when its digest matches the manifest', async () => {
  const bytes = new TextEncoder().encode('headers-archive-bytes');
  const fetchImpl = fakeFetch({
    [`${DIST}SHASUMS256.txt`]: manifestFor([[sha256(bytes), HEADERS]]),
    [`${DIST}${HEADERS}`]: bytes,
  });
  const got = await downloadVerified({ dist: DIST, filename: HEADERS, fetchImpl });
  expect(Buffer.from(got).equals(Buffer.from(bytes))).toBe(true);
});

test('downloadVerified returns the Windows node.lib when its digest matches the manifest', async () => {
  const bytes = new TextEncoder().encode('node-lib-bytes');
  const fetchImpl = fakeFetch({
    [`${DIST}SHASUMS256.txt`]: manifestFor([[sha256(bytes), WIN_LIB]]),
    [`${DIST}${WIN_LIB}`]: bytes,
  });
  const got = await downloadVerified({ dist: DIST, filename: WIN_LIB, fetchImpl });
  expect(Buffer.from(got).equals(Buffer.from(bytes))).toBe(true);
});

test('downloadVerified fails closed when the artifact does not match the manifest', async () => {
  const fetchImpl = fakeFetch({
    [`${DIST}SHASUMS256.txt`]: manifestFor([[sha256(new TextEncoder().encode('the real artifact')), HEADERS]]),
    [`${DIST}${HEADERS}`]: new TextEncoder().encode('a substituted artifact'),
  });
  await expect(downloadVerified({ dist: DIST, filename: HEADERS, fetchImpl })).rejects.toThrow(/checksum mismatch/);
});

test('downloadVerified fails closed when the manifest has no entry for the artifact', async () => {
  const bytes = new TextEncoder().encode('headers-archive-bytes');
  const fetchImpl = fakeFetch({
    [`${DIST}SHASUMS256.txt`]: manifestFor([[sha256(bytes), 'some-other-file.tar.gz']]),
    [`${DIST}${HEADERS}`]: bytes,
  });
  await expect(downloadVerified({ dist: DIST, filename: HEADERS, fetchImpl })).rejects.toThrow(/no entry/);
});

test('downloadVerified fails closed when the manifest cannot be fetched', async () => {
  const bytes = new TextEncoder().encode('headers-archive-bytes');
  const fetchImpl = fakeFetch({ [`${DIST}${HEADERS}`]: bytes });
  await expect(downloadVerified({ dist: DIST, filename: HEADERS, fetchImpl })).rejects.toThrow(/SHASUMS256\.txt/);
});

// #3276: size is judged while streaming, not after buffering. The chunk
// source reuses one chunk buffer, so an over-cap stream can be driven
// past 256 MiB without allocating it; the oracle is the cancellation and
// the pull count — reading stops on the first crossing chunk.
const streamedFetch = ({ manifest, artifactChunks, chunkSize }) => {
  const state = { manifestCancelled: false, artifactCancelled: false, artifactPulls: 0 };
  const streamOf = (total, onCancel, onPull) => new ReadableStream({
    pull(controller) {
      onPull();
      if (streamOf.served < total) { streamOf.served += 1; controller.enqueue(new Uint8Array(chunkSize)); }
      else controller.close();
    },
    cancel() { onCancel(); },
  }, { highWaterMark: 0 });
  const fetchImpl = async (url) => {
    if (String(url).endsWith('SHASUMS256.txt')) {
      if (manifest !== undefined) return new Response(manifest, { status: 200 });
      streamOf.served = 0;
      return new Response(streamOf(Math.ceil((MAX_MANIFEST_BYTES + 1) / chunkSize), () => { state.manifestCancelled = true; }, () => {}), { status: 200 });
    }
    streamOf.served = 0;
    return new Response(streamOf(artifactChunks, () => { state.artifactCancelled = true; }, () => { state.artifactPulls += 1; }), { status: 200 });
  };
  return { fetchImpl, state };
};

test('downloadVerified rejects an over-cap manifest while streaming and cancels it', async () => {
  const { fetchImpl, state } = streamedFetch({ chunkSize: 1024 * 1024, artifactChunks: 1 });
  await expect(downloadVerified({ dist: DIST, filename: HEADERS, fetchImpl })).rejects.toThrow(/SHASUMS256\.txt exceeded/);
  expect(state.manifestCancelled).toBe(true);
});

test('downloadVerified rejects an over-cap artifact while streaming and cancels it', async () => {
  const bytes = new TextEncoder().encode('headers-archive-bytes');
  const chunkSize = 16 * 1024 * 1024;
  const { fetchImpl, state } = streamedFetch({
    manifest: manifestFor([[sha256(bytes), HEADERS]]),
    chunkSize,
    artifactChunks: Math.ceil(MAX_ARTIFACT_BYTES / chunkSize) + 2,
  });
  await expect(downloadVerified({ dist: DIST, filename: HEADERS, fetchImpl })).rejects.toThrow(/exceeded/);
  expect(state.artifactCancelled).toBe(true);
  expect(state.artifactPulls).toBeLessThan(Math.ceil(MAX_ARTIFACT_BYTES / chunkSize) + 2);
});

test('downloadVerified fails closed on a malformed manifest', async () => {
  const bytes = new TextEncoder().encode('headers-archive-bytes');
  const fetchImpl = fakeFetch({
    [`${DIST}SHASUMS256.txt`]: 'garbage line with no digest\n',
    [`${DIST}${HEADERS}`]: bytes,
  });
  await expect(downloadVerified({ dist: DIST, filename: HEADERS, fetchImpl })).rejects.toThrow(/malformed/);
});
