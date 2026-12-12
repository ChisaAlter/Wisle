# deepseek-harness — Desktop Fork Sync & Reconciliation Runbook

Single reconciliation runbook for Wisle's vendored fork of [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness).

- Upstream pin: [`vendor/harness-upstream.json`](../harness-upstream.json) (`repo` / `ref` / `sha` / `npm`)
- Sync & build scripts: [`scripts/sync-upstream.js`](../../scripts/sync-upstream.js) (`src/shared/harness-sync.js`) and [`scripts/setup-harness.js`](../../scripts/setup-harness.js)
- Desktop fork registry & diff-coverage gate: [`src/shared/harness-desktop-forks.js`](../../src/shared/harness-desktop-forks.js)
- Repository overview: [`AGENTS.md`](../../AGENTS.md)

## Upstream sync steps

1. Ensure the working tree is clean before starting a sync (`git status` must be empty).
2. Preview the merge against the target upstream tag and commit SHA with `--dry-run`:
   ```bash
   npm run sync:harness -- --dry-run --ref <tag> --sha <40-char-sha>
   ```
   `sync:harness` creates an isolated detached worktree, merges the target commit onto the current `vendor/deepseek-harness/` tree, computes `changedFiles` from the pure git merge tree, aligns unpinned `DESKTOP_PACKAGES` manifests in the temporary worktree to the target upstream `npm` version (without staging them into `changedFiles`), and runs `assertDesktopForks` before cleaning up. Neither `vendor/deepseek-harness/` nor `vendor/harness-upstream.json` is mutated during `--dry-run`.
3. Execute the sync:
   ```bash
   npm run sync:harness -- --ref <tag> --sha <40-char-sha>
   ```
   - On a clean merge, `sync:harness` aligns all unpinned `DESKTOP_PACKAGES` manifests inside the isolated worktree to the target upstream `npm` version (leaving explicitly pinned overrides such as `ui-codex-sidebar` and `ui-visual-replies` untouched), stages those manifest updates, runs `assertDesktopForks` against the merged worktree, and then applies the merged tree under `vendor/deepseek-harness/` and updates `vendor/harness-upstream.json`. If a clean merge fails before applying (for example, when `assertDesktopForks` detects a dropped fork marker), the main working tree and `vendor/harness-upstream.json` remain untouched and the isolated worktree and `refs/backup/harness-pre-sync` are automatically cleaned up so the command can be retried immediately without `--abort`.
   - On conflicts (exit code `2`), `sync:harness` preserves the isolated worktree, `refs/backup/harness-pre-sync`, and `dsh-harness-sync.json`. Resolve conflicts inside the isolated worktree printed by the command, stage resolved files with `git add`, and run:
     ```bash
     npm run sync:harness -- --continue
     ```
     `--continue` automatically aligns unpinned `DESKTOP_PACKAGES` manifests to the target upstream `npm` version and stages them before running `assertDesktopForks` and applying the merged tree.
   - To cancel an in-progress sync and remove the isolated worktree and backup ref:
     ```bash
     npm run sync:harness -- --abort
     ```
4. Rebuild the shipped Harness profile and run verification gates:
   ```bash
   npm run setup:harness
   node scripts/verify-md-links.mjs
   node scripts/check-regression-guards.mjs
   ```

## Conflict resolution rules

- **Desktop-owned packages (`DESKTOP_PACKAGES`)**: Keep all packages registered in `DESKTOP_PACKAGES` and their bundle rows in `COMPOSITION_ROWS` (`packages/bundle/base/cordis.patch.yml` and `packages/bundle/web-app/cordis.patch.yml`). Independently versioned or prebuilt packages (such as `ui-visual-replies` and `ui-codex-sidebar`) declare explicit `version` and optional `skipTsconfig` fields in `DESKTOP_PACKAGES`.
- **Inline upstream edits (`FORK_FILE_MARKERS`)**: Never resolve a conflict purely toward upstream if doing so drops desktop behavior, tokens, slots, or motion recipes. `sync:harness` runs `assertDesktopForks` before applying the merged tree and aborts before mutating the working tree if any registered marker regresses.
- **Diff-coverage ratchet (`assertUpstreamDiffCoverage`)**: Every modified non-test, non-snapshot upstream source or config file outside `DESKTOP_PACKAGES` must have either:
  - Behavioral `includes` / `excludes` assertions in `FORK_FILE_MARKERS` (in `src/shared/harness-desktop-forks.js` or a wave module), or
  - An explicit, reviewed waiver with a non-empty `reason` string in `NON_BEHAVIORAL_UPSTREAM_DIFFS` (for non-behavioral docs, lockfiles, metadata, or binary assets).
- **CI enforcement**: `scripts/check-regression-guards.mjs` runs both `assertDesktopForks` (using `vendor/harness-upstream.json#npm`) and `assertUpstreamDiffCoverage` in the zero-dependency `scope` job on every pull request.

## Retained-session contracts

- Desktop consumers hold retained Session references across workspace navigation and transfer drafts before releasing the previous Session.
- Opened Sessions that have no active watcher release their resident Agent via `IdleSessionRelease` (`packages/api/session-controller/src/idle-release.ts`) instead of remaining resident in the Host until restart.
- No-directory sessions use the Host-advertised `scratchCwd` baseline (`workspace-controller`), and registering a directory re-adopts its sessions cleanly.
- Bot and Project continuations preserve explicit `cwd`, `agentPreset`, and `admissionPolicy` metadata without altering ordinary Team or Session ownership.

## GUI contract invariants

- **Modal focus ownership**: Closing a modal respects a live focused control owned by the caller; when the original trigger is disabled or exiting, focus falls back to the parent container's autofocus target rather than letting stale restoration preempt a new foreground layer.
- **Retained exit animations**: Disclosure, dock, and popover tests assert exit interaction and accessibility state first, then wait for the configured exit phase before asserting DOM unmount. Do not disable exit motion to satisfy stale immediate-unmount assertions.
- **Shared tokens and role geometry**: Desktop radii, materials, focus rings, and titlebar/overflow menus consume shared `--dsw-*` / `--dsh-*` tokens and shared scrollbar bindings without duplicating elevation strokes or hardcoding parallel palettes.
- **Caption band and drag regions**: Interactive controls subtract themselves with `-webkit-app-region: no-drag` strictly within drag rows/controls scopes; non-interactive decorations and blank titlebar space remain draggable.
- **Single right-panel ownership**: One full-height column owns the right sidebar guide and surface content (`ui-layout` / `ui-sidebar-right` / `ui-surfaces`); no second classic surfaces host or toggle is reintroduced.
- **Regression fixtures and client catalog**: Client catalog generation normalizes CRLF before escaping TypeScript strings; replay fixtures use current service/provider names and never silently rewrite snapshots unless explicitly refreshed.

## Runtime instance layout

- **Realpath instance graph**: Packaging collects production dependencies, installed optional dependencies, and peer closures keyed by source directory `realpath`, preserving shared vs. isolated module instances rather than flattening or merging distinct peer graphs.
- **Relocatable directory-link manifest (`.dsh-runtime-links.json` v1)**: Workspace packages retain their relative `apps/`, `packages/`, and `vendor/` paths; third-party packages are stored once per source instance under a short hashed directory ID. Before archiving, links are removed so tar archives contain only plain files and the manifest; on extraction, links are reconstructed relative to the new root (directory junctions on Windows, directory symlinks on POSIX).
- **Safety boundaries**: Link restoration rejects path traversal, duplicate targets, replacing ordinary directories, or escaping parent links, and validates both explicit deploy and full source assembly through the same instance-graph verifier (`scripts/runtime-instance-graph.js` and `scripts/runtime-archive.js`).
