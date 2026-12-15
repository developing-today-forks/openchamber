# Changed-files gate

## Ownership

`check-changed.mjs` runs the pre-commit checks and compares lint findings and file sizes with the branch base. `check-dead-code.mjs` owns Knip's snapshot and issue-type list, shared with the deliberate-unused-method fixture. Package scripts own the individual checks.

## Invariants

- Dead-code analysis sees tracked files in their current state and untracked files that Git does not ignore. Deleted files stay absent.
- Knip's gitignore rules must not match ancestors outside the checkout.
- The analysis snapshot retains external dependencies through links, but workspace imports resolve to that snapshot's own sources. The enumerated source graph and TypeScript's reference graph must share canonical paths. Cleanup removes only the snapshot, including after a failed check.

## Decisions

### Why lint scripts resolve Bun before spawning it

An npm install can put only `bun.cmd` and `bunx.cmd` on the Windows `PATH`. Node cannot spawn these shims directly. The gate, its server lint step, and `deslop` use the shared resolver and run oxlint with `bun x`.

### Why Knip runs in a temporary source snapshot

Knip 5.80.0 passes absolute package entry patterns to fast-glob with relative gitignore patterns. The repository's `*.local` rule then matches the `.local` ancestor of OpenCode worktrees and loses package source mappings. A root symlink also produces incorrect results because resolvers canonicalize paths back into the original checkout.

The dead-code runner always copies only the files listed by `git ls-files --cached --others --exclude-standard` into a system temporary directory. It creates root and package `node_modules` directories with external dependency links and redirects local workspace links to the copied workspaces, keeping imports in the enumerated source graph. Regular dependency metadata files are copied, so Windows needs no file-symlink privilege. Git metadata and ignored outputs, including `tmp`, `dist`, browser profiles and `packages/web/build`, stay out of the snapshot.

### Why class analysis resolves React's declarations

Knip's JS-first resolver takes React's runtime entry before TypeScript can resolve its declarations. That loses the generic type of `useRef.current` and reports live class methods as unused. The copied UI tsconfig points React at the resolved installed declarations; a missing target fails before analysis, and comments and trailing commas are parsed as JSONC. The application's tsconfig stays unchanged. A copied config symlink is replaced as a leaf, and a config directory escaping the snapshot is rejected before writing. The same snapshot preparation runs in visible checkouts and hidden worktrees. Knip retains single-program analysis because `--isolate-workspaces` disables class-member checks. The runner invokes its fixture before every local and CI analysis. The fixture verifies that direct and React-ref uses count while a deliberate unused method remains reported.

Runtime sockets and other special filesystem entries are skipped because Knip analyzes files and they cannot be copied. Copy-on-write is requested where available, but the snapshot also stays source-sized on filesystems without it. No issue types or ignore rules are disabled, and the original checkout stays in place. POSIX uses `/tmp` so a hidden `TMPDIR` cannot reintroduce the failure.
