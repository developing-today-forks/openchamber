// Types for test-env-guard.mjs, the test-environment guard every earliest
// test entrypoint loads. The implementation stays JavaScript because Node
// and Bun preloads load it before any TypeScript step runs.

export interface ProtectedLiveRoots {
  accountHome: string;
  homes: string[];
  protectedDirs: string[];
}

export interface TestEnvGuardOptions {
  accountHome?: string;
  platform?: string;
  allowedRoot?: string;
  requireIsolatedRoots?: boolean;
  roots?: ProtectedLiveRoots;
}

export interface ProvisionIsolatedTestEnvOptions extends TestEnvGuardOptions {
  mutate?: boolean;
  explicitDb?: boolean;
}

export interface IsolatedTestEnvDirs {
  home: string;
  data: string;
  config: string;
  state: string;
  cache: string;
  runtime: string;
  configDirs: string;
  dataDirs: string;
  openchamberData: string;
  managedRegistry: string;
  tmp: string;
}

export type TestEnvironment = Record<string, string | undefined>;

export declare function canonicalizePath(targetPath: string): string;

export declare function isPathWithin(candidatePath: string, rootPath: string): boolean;

export declare function resolveRealAccountHome(): string;

export declare function buildProtectedLiveRoots(options?: TestEnvGuardOptions): ProtectedLiveRoots;

export declare function isProtectedLivePath(
  candidatePath: string,
  options?: TestEnvGuardOptions,
): { protected: boolean; reason?: string };

export declare function assertSafeTestEnvironment(
  env?: TestEnvironment,
  options?: TestEnvGuardOptions,
): ProtectedLiveRoots;

export declare function provisionIsolatedTestEnv(
  rootDir: string,
  env?: TestEnvironment,
  options?: ProvisionIsolatedTestEnvOptions,
): { dirs: IsolatedTestEnvDirs; env: TestEnvironment; canonicalRoot: string };
