// Minimal type declarations for bun:test to satisfy tsc.
// Only the subset used by our test files is declared.
// Mirrors packages/ui/src/types/bun-test.d.ts (the house precedent):
// this package's tsconfig declares types:["node"], so without a local
// declaration the one .ts test importing 'bun:test'
// (bridge-fs-helpers-attachment.test.ts) fails type-check with TS2307.

declare module "bun:test" {
  // T is the value under assertion. Equality/containment operands carry
  // the caller's expected type E: tests assert against partial fixtures
  // and narrower literals, so the operand relation is the runtime
  // assertion itself, not a compile-time assignability check.
  export function describe(name: string, fn: () => void): void;
  export function test(name: string, fn: () => void | Promise<void>, timeoutMs?: number): void;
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
    rejects: {
      toThrow(expected?: string | RegExp | (new (...args: never[]) => Error)): Promise<void>;
      toBeInstanceOf(expected: new (...args: never[]) => object): Promise<void>;
    };
    toBeGreaterThan(expected: number): void;
    toBeGreaterThanOrEqual(expected: number): void;
    toBeLessThan(expected: number): void;
    toBeLessThanOrEqual(expected: number): void;
    toHaveLength(expected: number): void;
    toBeInstanceOf(expected: abstract new (...args: never[]) => object): void;
    toHaveProperty(path: string): void;
    not: {
      toEqual<E>(expected: E): void;
      toBe<E>(expected: E): void;
      toContain<E>(expected: E): void;
      toBeNull(): void;
      toHaveProperty(path: string): void;
    };
  }
  export function expect<T>(value: T): ExpectResult<T>;
  export function beforeAll(fn: () => void | Promise<void>): void;
  export function beforeEach(fn: () => void | Promise<void>): void;
  export function afterEach(fn: () => void | Promise<void>): void;
  export function afterAll(fn: () => void | Promise<void>): void;
  export function setDefaultTimeout(timeoutMs: number): void;
  // Mock<T> matches the bun:test runtime mock: T (callable) plus spy methods.
  // Tests that need to swap implementations at runtime cast through `Mock<T>`.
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
    mockResolvedValue(value: Awaited<R>): Spy<T, R>;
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
}
