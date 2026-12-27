import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createSavedWorkflows } from './saved';
import { OpenChamberControlError } from '../openchamber-control/error.js';

vi.mock('../openchamber-control/error.js', () => ({
  OpenChamberControlError: vi.fn((msg: string, code?: number) => {
    const err = new Error(msg) as OpenChamberControlErrorMock;
    err.code = code;
    return err;
  }),
}));

type OpenChamberControlErrorMock = Error & { code?: number };

const mockReadFile = vi.fn();
const mockReaddir = vi.fn();
const mockStat = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
});

const makeFs = () => ({
  readFile: mockReadFile,
  readdir: mockReaddir,
  stat: mockStat,
});

describe('saved workflows', () => {
  it('should reject files larger than max byte limit', async () => {
    mockStat.mockResolvedValueOnce({ size: 10 * 1024 * 1024 } as any); // 10 MB > 5 MB limit
    const saved = createSavedWorkflows({ fsPromises: makeFs(), path: { join: (a, ...b) => [...a, ...b].join('/') } as any });
    await expect(saved.read('someDir', 'large')).rejects.toThrow(OpenChamberControlError);
    await expect(saved.read('someDir', 'large')).rejects.toMatchObject({ code: 413 });
  });

  it('should read and parse a normal small file', async () => {
    mockStat.mockResolvedValueOnce({ size: 1000 } as any);
    mockReadFile.mockResolvedValueOnce('export const meta = { name: "small", description: "small", phases: [] }; console.log("test");');
    const saved = createSavedWorkflows({ fsPromises: makeFs(), path: { join: (a, ...b) => [...a, ...b].join('/') } as any });
    const result = await saved.read('someDir', 'small');
    expect(result).toBe('export const meta = { name: "small", description: "small", phases: [] }; console.log("test");');
  });

  it('should list files respecting total byte limit', async () => {
    // First file 20 MB, second file 30 MB, third file 40 MB -> total 90 MB > 50 MB limit
    mockStat
      .mockResolvedValueOnce({ size: 20 * 1024 * 1024 } as any)
      .mockResolvedValueOnce({ size: 30 * 1024 * 1024 } as any)
      .mockResolvedValueOnce({ size: 40 * 1024 * 1024 } as any);
    mockReaddir.mockResolvedValue(['a.js', 'b.js', 'c.js']);
    mockReadFile.mockResolvedValue('export const meta = { name: "small", description: "small", phases: [] };');
    const saved = createSavedWorkflows({ fsPromises: makeFs(), path: { join: (a, ...b) => [...a, ...b].join('/') } as any });
    const files = await saved.list('someDir');
    expect(files).toHaveLength(2);
    expect(mockReadFile).toHaveBeenCalledTimes(2);
  });

  it('should list files respecting file count limit', async () => {
    // Mock many small files
    mockReaddir.mockResolvedValue(Array.from({ length: 600 }, (_, i) => `file${i}.js`));
    mockStat.mockResolvedValue({ size: 100 } as any);
    mockReadFile.mockResolvedValue('export const meta = { name: "small", description: "small", phases: [] };');
    const saved = createSavedWorkflows({ fsPromises: makeFs(), path: { join: (a, ...b) => [...a, ...b].join('/') } as any });
    const files = await saved.list('someDir');
    expect(files).toHaveLength(500);
  });
});