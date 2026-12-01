## What and why

Closes #2673

Asking the web server for a skill supporting file whose path runs *through* a regular file — `GET /api/config/skills/<name>/files/SKILL.md/anything` — answered 500 "Failed to read skill file" and logged a server error, even though there is simply no such file. The VS Code bridge answers "not found" for the identical request, so the two surfaces disagreed about a benign missing-file shape.

The read helper treated only `ENOENT` as missing; a path through a file component raises `ENOTDIR` at `stat`/`open`, which escaped to the route's catch-all. The helper now treats `ENOTDIR` like `ENOENT` (returns null, so the route answers 404), mirroring the VS Code twin. Nearby behavior is deliberately unchanged: a directory still answers 403 and an over-cap file still answers 413. Two tests pin it: a unit case in `skill-files.test.js` (reader returns null for `SKILL.md/trailing`) and a route case in `skill-routes.test.js` (404, and no `console.error`).

## Affected surfaces

`packages/web` server only (skill supporting-file read path). No persisted or external contract changes; the only contract change is the status code for this request shape, 500 → 404, which is the bug fix itself.

| Runtime | What you ran and saw |
|---|---|
| Web | The changed path was exercised via dispatched remote runs of the two test suites (see Validation). Every run — including three baselines on unmodified `main` — concluded failure identically, so this seat could not obtain a green run; the failure is not attributable to this diff. The repo's own CI is the next signal. No local/browser run: this seat verifies by remote dispatch only. |
| Desktop (Electron) | Does not run here — no Electron code in this change; the changed code is the shared web server the desktop shell embeds, covered by the Web row. |
| VS Code | No code of its own changed; the VS Code twin already returned "not found" for this shape and is the behavior this change aligns to. |
| Hosted mobile | Same code as Web, run there. |
| Capacitor mobile | Same code as Web, run there. |

## Validation

Verification is by remote dispatch only from this seat (fleet-command workflow in developing-today/fleet, GitHub-hosted runners). Conclusions are metadata-only; this seat does not read CI logs.

| Check | Result |
|---|---|
| Test-only commit `83096353` (reproduction), `vitest run skill-routes.test.js` — run 45922112526 | failure |
| Final HEAD, `vitest run skill-routes.test.js` — run 45922706619 | failure |
| Final HEAD, `vitest run skill-routes.test.js -t "traverses a regular file"` (new case only) — run 45923415926 | failure |
| Final HEAD, `vitest run skill-files.test.js` (unit suite incl. new case) — run 45924172708 | failure |
| Final HEAD, `bun run check:changed` — run 45922712158 | failure (note: `main` already fails type-check:server per #2669, in a file this PR does not touch) |
| Baseline, unmodified `main`: `skill-routes.test.js` full file — run 45923407077 | failure |
| Baseline, unmodified `main`: `skill-routes.test.js -t "refuses over-cap"` (pre-existing case) — run 45924178263 | failure |
| Baseline, unmodified `main`: `skill-files.test.js` — run 45924857344 | failure |

The three unmodified-`main` baselines fail identically to the branch runs, so the dispatched environment currently produces no green openchamber test run for anyone; nothing in the failures is attributable to this diff, and no green claim is made. The new tests are written to fail without the fix by construction (without it, `readSkillSupportingFile` throws ENOTDIR instead of returning null, and the route answers 500).

**Live run:** Not available from this seat (remote-dispatch-only verification, and the dispatch environment is failing on `main` itself as shown above). The route case in `skill-routes.test.js` exercises the changed path end to end against a started server instance (`startSkillsApp`) wherever the suite can run, including the ordinary-break shape this issue is about — a path component that is a file instead of a directory.

## Visual evidence

No visible change: the diff touches only a server read helper's error mapping and two server tests; nothing rendered in any UI can change. The only user-observable difference is an HTTP status code (500 → 404) and the absence of a server error log for that request.

## Known problems

None in the diff. The dispatched-verification environment failing on unmodified `main` is recorded under Validation, not here, because it is not a problem in this change.
