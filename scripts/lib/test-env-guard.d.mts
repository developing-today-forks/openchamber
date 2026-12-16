// Type declarations for test-env-guard.mjs, the live-data guard every test
// entrypoint loads before any test module. The implementation stays plain
// JavaScript (Node and Bun load it directly as a preload); this file only
// gives its TypeScript importers (the UI test preload, the web test helpers)
// the shapes the implementation actually returns.

export interface ProtectedLiveRoots {
  accountHome: string;
  homes: string[];
  protectedDirs: string[];
}

export interface ProtectedLiveRootOptions {
  accountHome?: string;
  platform?: NodeJS.Platform;
}

export interface SafeTestEnvironmentOptions extends ProtectedLiveRootOptions {
  allowedRoot?: string;
}

export interface ProtectedLivePathVerdict {
  protected: boolean;
  reason?: string;
}

export interface IsolatedTestEnvOptions extends SafeTestEnvironmentOptions {
  mutate?: boolean;
  explicitDb?: boolean;
}

export declare function canonicalizePath(targetPath: string): string;

export declare function isPathWithin(candidatePath: string, rootPath: string): boolean;

export declare function resolveRealAccountHome(): string;

export declare function buildProtectedLiveRoots(options?: ProtectedLiveRootOptions): ProtectedLiveRoots;

export declare function isProtectedLivePath(
  candidatePath: string,
  options?: { roots?: ProtectedLiveRoots } & ProtectedLiveRootOptions,
): ProtectedLivePathVerdict;

export declare function assertSafeTestEnvironment(
  env?: Record<string, string | undefined>,
  options?: SafeTestEnvironmentOptions,
): ProtectedLiveRoots;

export declare function provisionIsolatedTestEnv(
  rootDir: string,
  env?: Record<string, string | undefined>,
  options?: IsolatedTestEnvOptions,
): Record<string, string | undefined>;
