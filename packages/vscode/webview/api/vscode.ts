import type { JsonValue } from '@openchamber/sdk';
import type {
  VSCodeAPI,
  VSCodePickFilesResult,
  VSCodeSaveImageRequest,
  VSCodeSaveImageResult,
  VSCodeSaveMarkdownRequest,
  VSCodeSaveMarkdownResult,
} from '@openchamber/ui/lib/api/types';
import { executeVSCodeCommand, openVSCodeExternalUrl, sendBridgeMessage, sendBridgeMessageWithOptions } from './bridge';

export const createVSCodeActionsAPI = (): VSCodeAPI => ({
  async executeCommand(command: string, ...args: unknown[]): Promise<JsonValue | undefined> {
    const result = await executeVSCodeCommand(command, args);
    // SAFETY: command results cross the bridge serialized as JSON, so the
    // payload is a JsonValue by construction.
    return result.result as JsonValue | undefined;
  },

  async openExternalUrl(url: string): Promise<void> {
    await openVSCodeExternalUrl(url);
  },

  async addWorkspaceFolder(path: string): Promise<Array<{ name: string; path: string }>> {
    const result = await sendBridgeMessage<{ workspaceFolders: Array<{ name: string; path: string }> }>(
      'api:workspace:addFolder',
      { path },
    );
    return Array.isArray(result?.workspaceFolders) ? result.workspaceFolders : [];
  },

  async pickFiles(options?: { extensions?: string[] }): Promise<VSCodePickFilesResult> {
    return sendBridgeMessageWithOptions<VSCodePickFilesResult>('api:files/pick', options, { timeoutMs: 0 });
  },

  async saveImage(payload: VSCodeSaveImageRequest): Promise<VSCodeSaveImageResult> {
    return sendBridgeMessageWithOptions<VSCodeSaveImageResult>('api:files/save-image', payload, { timeoutMs: 0 });
  },

  async saveMarkdown(payload: VSCodeSaveMarkdownRequest): Promise<VSCodeSaveMarkdownResult> {
    return sendBridgeMessageWithOptions<VSCodeSaveMarkdownResult>('api:files/save-markdown', payload, { timeoutMs: 0 });
  },
});
