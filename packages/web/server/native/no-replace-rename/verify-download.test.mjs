import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { downloadVerified, parseShasums256 } from './verify-download.mjs';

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

test('downloadVerified fails closed on a malformed manifest', async () => {
  const bytes = new TextEncoder().encode('headers-archive-bytes');
  const fetchImpl = fakeFetch({
    [`${DIST}SHASUMS256.txt`]: 'garbage line with no digest\n',
    [`${DIST}${HEADERS}`]: bytes,
  });
  await expect(downloadVerified({ dist: DIST, filename: HEADERS, fetchImpl })).rejects.toThrow(/malformed/);
});
