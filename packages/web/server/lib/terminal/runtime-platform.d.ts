import 'path';

declare module 'path' {
  interface PlatformPath {
    resolve(path: string): string;
  }
}

declare global {
  var Bun: { readonly version: string } | undefined;
}
