declare module "bun:test" {
  export function describe(name: string, fn: () => void): void;
  export function test(name: string, fn: () => void | Promise<void>, timeoutMs?: number): void;
  export namespace test {
    function skip(name: string, fn: () => void | Promise<void>, timeoutMs?: number): void;
  }
  export interface ExpectResult<T> {
    toEqual<E>(expected: E): void;
    toBe<E>(expected: E): void;
    toBeTruthy(): void;
    toBeFalsy(): void;
    toBeNull(): void;
    toThrow(expected?: string | RegExp | (new (...args: never[]) => Error)): void;
    toContain<E>(expected: E): void;
    toBeDefined(): void;
    toBeUndefined(): void;
    toMatchObject<E>(expected: E): void;
    resolves: {
      toEqual<E>(expected: E): Promise<void>;
    };
    rejects: {
      toThrow(expected?: string | RegExp | (new (...args: never[]) => Error)): Promise<void>;
      toBeInstanceOf(expected: new (...args: never[]) => object): Promise<void>;
    };
    toBeGreaterThan(expected: number): void;
    toBeGreaterThanOrEqual(expected: number): void;
    toBeLessThan(expected: number): void;
    toBeLessThanOrEqual(expected: number): void;
    toBeCloseTo(expected: number, numDigits?: number): void;
    toHaveLength(expected: number): void;
    toHaveBeenCalled(): void;
    toHaveBeenCalledTimes(expected: number): void;
    toBeInstanceOf(expected: abstract new (...args: never[]) => object): void;
    toHaveProperty(path: string): void;
    not: {
      toHaveBeenCalled(): void;
      toEqual<E>(expected: E): void;
      toBe<E>(expected: E): void;
      toContain<E>(expected: E): void;
      toBeNull(): void;
      toHaveProperty(path: string): void;
    };
  }
  export function expect<T>(value: T): ExpectResult<T>;
  export interface AsymmetricMatcher {
    readonly $$typeof: symbol;
  }
  export namespace expect {
    function arrayContaining(expected: readonly unknown[]): AsymmetricMatcher;
    function stringContaining(expected: string): AsymmetricMatcher;
  }
  export function beforeAll(fn: () => void | Promise<void>): void;
  export function beforeEach(fn: () => void | Promise<void>): void;
  export function afterEach(fn: () => void | Promise<void>): void;
  export function afterAll(fn: () => void | Promise<void>): void;
  export function setDefaultTimeout(timeoutMs: number): void;
  export function setSystemTime(now?: Date | number): void;
  export interface Mock<T extends (...args: never[]) => R, R = ReturnType<T>> {
    (...args: Parameters<T>): ReturnType<T>;
    mockImplementation(fn: T): Mock<T, R>;
    mockReturnValue(value: R): Mock<T, R>;
    mockReset(): Mock<T, R>;
  }
  export interface Spy<T extends (...args: never[]) => R, R = ReturnType<T>> extends Mock<T, R> {
    mock: { calls: Parameters<T>[] };
    mockImplementation(fn: T): Spy<T, R>;
    mockImplementationOnce(fn: T): Spy<T, R>;
    mockReturnValue(value: R): Spy<T, R>;
    mockResolvedValue(value: Awaited<R>): Spy<T, R>;
    mockResolvedValueOnce(value: Awaited<R>): Spy<T, R>;
    mockRejectedValue(value: Error): Spy<T, R>;
    mockRejectedValueOnce(value: Error): Spy<T, R>;
    mockRestore(): void;
  }
  export function spyOn<T, K extends keyof T>(target: T, method: K): Spy<Extract<T[K], (...args: never[]) => void>>;
  export function mock<T extends (...args: never[]) => R, R = ReturnType<T>>(fn?: T): Mock<T, R>;
  export namespace mock {
    function module<T extends object>(moduleName: string, factory: () => T): void;
    function restore(): void;
  }
  export namespace jest {
    function useFakeTimers(): void;
    function useRealTimers(): void;
    function advanceTimersByTime(ms: number): void;
    function runOnlyPendingTimers(): void;
    function advanceTimersToNextTimer(): void;
  }
}

declare module "bun" {
  export function gc(force?: boolean): void;
  export function plugin(options: {
    name: string;
    setup(build: {
      onResolve(options: { filter: RegExp; namespace?: string }, callback: (args: { path: string; importer: string }) => {
        path: string;
        namespace?: string;
      } | undefined): void;
      onLoad(options: { filter: RegExp; namespace?: string }, callback: (args: { path: string }) => {
        contents: string;
        loader: "js" | "ts";
      }): void;
    }): void;
  }): void;
}
