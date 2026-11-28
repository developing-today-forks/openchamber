## Evidence

`packages/web/server/lib/workflows/sandbox.ts:177-182` starts a worker with a heap limit but no wall-clock deadline. `packages/web/server/lib/workflows/runtime.ts:473-500` awaits `sandbox.result` without a deadline; the only termination path is an explicit `workflow.stop` at `:637-646`. A saved workflow body such as `while (true) {}` therefore leaves its run in `running` indefinitely and continuously consumes a worker thread/core until someone notices and explicitly stops it.

Reproduced on `origin/main` `e0c13fc4c109529f259da7845eded768a1976fe4`: calling `runWorkflowSandbox({ body: "while (true) {}", ... })` left `result` unsettled after 100 ms (`settledAfter100ms: false`); calling `terminate()` then settled it. The worker heap cap does not bound CPU time.

## Why it matters

A non-terminating workflow (including an accidental loop) can occupy a worker indefinitely. Repeating this across runs can consume CPU and worker resources, and run completion/reporting never occurs without manual intervention.

## Acceptance criteria

- Define and enforce a wall-clock execution limit for workflow script evaluation; on expiry terminate the worker and settle the run with a clear timeout failure.
- Ensure timeout cleanup aborts outstanding agent work and releases active-run bookkeeping just like other terminal outcomes.
- Add a regression test using an infinite-loop body proving automatic termination and final run state, plus a control showing a normal workflow still completes.
- Document the limit and any user-visible timeout behavior.
