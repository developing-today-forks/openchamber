type JsonObject = { [key: string]: JsonValue };
type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;

declare global {
  interface Window {
    __OPENCHAMBER_VSCODE_SHIKI_THEMES__?: {
      light?: Record<string, JsonValue>;
      dark?: Record<string, JsonValue>;
    } | null;
  }
}

export {};

