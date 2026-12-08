# Roadmap

This is the roadmap for the fork. It is grouped by area, and each row has a horizon: Now, Next, Later or Ideas. How the roadmap works, and how it connects to designs and plans, is in [`planning/README.md`](planning/README.md).

A row records intent. It is not a product decision and it is not a go-ahead to build. A new control, a changed default or a changed shortcut waits for the maintainer's answer, as `CLAUDE.md` says.

Sources: open issues, [`TODO.md`](TODO.md), tracker issue #25 and the merged PRs of 2026-10-18, 2026-10-19, 2026-10-20, 2026-10-21, 2026-10-22 and 2026-10-23.

## Areas

| Area                                                                    | Current focus                                            |
| ----------------------------------------------------------------------- | -------------------------------------------------------- |
| [Releases and live validation](#releases-and-live-validation)           | No release since `v2.2.0`. Waiting on time on the Mac    |
| [Sessions and sidebar](#sessions-and-sidebar)                           | Layout options for the phone and the session rows        |
| [Nested subagents](#nested-subagents)                                   | Shipped, including the parent-cycle and any-depth fixes  |
| [Agent control and worktrees](#agent-control-and-worktrees)             | Merged, and not yet run in a live app                    |
| [Routing, knowledge and cost](#routing-knowledge-and-cost)              | Feature requests that depend on the OpenCode fork        |
| [Sync and transport](#sync-and-transport)                               | Durable cursors, a transcript that blanks                |
| [Upgrades without dropped sessions](#upgrades-without-dropped-sessions) | A supervisor and a versioned state store, both proposals |
| [Quality and CI](#quality-and-ci)                                       | Test isolation, anti-slop backlog, timeout caps          |

## Releases and live validation

`main` is more than 320 commits past `v2.2.0`, the only fork release. The agent control actions, worktree-by-default, the new sidebar layout and the worktree start points have never run in a live app. Issue #25 is the tracker. On 2026-10-17 the maintainer decided on an unsigned local build for the Mac, because there is no Apple ID.

| Title                                   | Horizon | Status   | Intent                                                                                                                                                                                          | Links |
| --------------------------------------- | ------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| Live validation of the merged work      | Now     | planned  | Call every control action with good and bad input, run worktree creation and the Auto-create switch, and use the sidebar with real requests. Do it on an isolated server first.                 | #25   |
| Cut a fork release newer than `v2.2.0`  | Now     | planned  | Dispatch `release.yml` at the validated commit. The version number is an open decision.                                                                                                         | #25   |
| Post-merge review of the sidebar layout | Now     | planned  | PR #20 merged before any review finished. Check the stored-layout upgrade path in particular.                                                                                                   | #25   |
| Install the fork build on the Mac       | Next    | proposed | Replace upstream's signed app with a locally built, unsigned fork build. It loses upstream's auto-update. The maintainer decides.                                                               | #25   |
| Open decisions after live use           | Later   | proposed | Whether new worktrees start from `origin/main`, agents create worktrees by default, the `openchamber/` branch prefix goes, the sidebar layout is the default, and which model names a worktree. | #25   |

## Sessions and sidebar


## Nested subagents

Subagents can launch subagents. Asks from any depth reach the root session, and Work Status nests running subagents under the one that started them. Ancestor walks count chains at any depth: the old 8-level cap is gone (#123).

## Agent control and worktrees

| Title                             | Horizon | Status   | Intent                                                                                                                                 | Links |
| --------------------------------- | ------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| Name the worktree-naming model    | Later   | proposed | Today the session's model names a worktree and delays the first turn by up to 15 s. Two cheaper options were offered and not answered. | #25   |

## Routing, knowledge and cost

These ask for features that sit on top of the OpenCode fork's routing and plan tracking. See `developing-today-forks/opencode`'s roadmap.


## Sync and transport

## Upgrades without dropped sessions



## Quality and CI

| Title                        | Horizon | Status      | Intent                                                                                                                                  | Links |
| ---------------------------- | ------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| Anti-slop backlog            | Later   | planned     | 9,498 findings in 1,086 files, worked in three phases from the cheapest.                                                                | #80   |

## Done

Completed work is recorded in GitHub — see closed issues and merged PRs.
