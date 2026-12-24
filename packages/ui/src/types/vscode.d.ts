import type { JsonValue } from '@/lib/opencode/model';

declare global {
  interface Window {
    __OPENCHAMBER_VSCODE_SHIKI_THEMES__?: {
      light?: Record<string, JsonValue>;
      dark?: Record<string, JsonValue>;
    } | null;
  }
}

export {};
