import { readBoundedResponseBytes } from '../shared/response-body.js';

// Mirrors MAX_DOCUMENT_BYTES in lib/source-control/document-versions.ts,
// where documentDataUrl enforces the same 30 MiB limit after decoding.
// The binary read enforces it while streaming instead: the bytes are
// judged as they arrive and the upstream read is cancelled on the first
// crossing chunk, so an oversized file is never fully buffered first.
export const MAX_BINARY_FILE_BYTES = 30 * 1024 * 1024;

interface BinaryFileRequester {
  get: (endpoint: string, options: { searchParams: { ref: string }; asStream: true }) => Promise<{ body: unknown; headers: HeadersInit | Record<string, string> }>;
}

interface BinaryFileClient {
  MergeRequests: {
    requester: BinaryFileRequester;
  };
}

export async function readGitLabBinaryFile(client: BinaryFileClient, projectId: string | number, path: string, ref: string) {
  const { body, headers } = await client.MergeRequests.requester.get(
    `projects/${encodeURIComponent(projectId)}/repository/files/${encodeURIComponent(path)}/raw`,
    { searchParams: { ref }, asStream: true },
  );
  if (!(body instanceof ReadableStream)) throw new Error('GitLab returned invalid file contents');
  const result = await readBoundedResponseBytes({ body, headers: new Headers(headers) }, MAX_BINARY_FILE_BYTES);
  if (result.tooLarge) {
    throw Object.assign(new Error('This file is too large to compare'), { status: 413, statusCode: 413, code: 'file-too-large' });
  }
  return result.bytes;
}
