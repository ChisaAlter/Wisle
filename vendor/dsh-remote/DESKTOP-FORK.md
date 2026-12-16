# dsh-remote — desktop fork notes

Vendored snapshot of [flymysql/dsh-remote](https://github.com/flymysql/dsh-remote) **v0.8.21** (MIT, `LICENSE` retained). Remote-work plugin for DeepSeek Harness: multi-machine SSH management, SFTP mirror workspaces, 20 `rw_*` model tools, port forwarding, TOFU host-key verification, audit log.

## Desktop deltas vs upstream v0.8.21

- [package.json](package.json) declares the supported DSH peers and Web client entry point. Check compatibility against the [desktop DSH pin](../harness-upstream.json).
- `lib/update.js` deleted together with its routes (`/dsh-remote/update-*`), the `updateMode`/`updateCheckIntervalMs` Config fields, and the auto-update timer — the desktop owns updates; a plugin must not self-update.
- Wisle replaces the upstream client with a Web client built from [plugin-src/client](plugin-src/client/). The `./client` export points to the generated `lib/client.js`; use `npm run prepare:dsh-remote-client` in the repository root.
- The plugin resolves runtime imports through its own dependencies. It reuses the host services rather than starting a second copy.
- The vendored dependencies exclude the optional native build tools for `ssh2`.
- Package name stays `dsh-remote` and joins `DROPPED_BASENAMES`: the built-in is the sole supply; existing `$DSH_HOME/remote-workspaces` data carries over.
- Host fixes on top of v0.8.21 (upstream candidates): `/dsh-remote/machines` update keeps a stored jump-host password when the edit form posts a blank `proxy.password` (blank = keep, same rule as the main password — the client only ever sees `passwordSet`); `/dsh-remote/test-connect` accepts `machineId` and falls back to that machine's stored `host`/`port`/`username`/`password`/`privateKeyPath`/`passphrase`/proxy secret plus its `useAgent`/`keyboardInteractive`/`hostKeyMode`, so a saved machine is actually testable (upstream only probed the active-machine config + explicit fields, so a saved machine could never be tested without resending everything).
- `lib/credential.js` never puts the plaintext password on argv (issue #428): macOS writes through `security -i` with the `add-generic-password` command on stdin (single-quoted tokens; newline passwords fall back cleanly), Windows feeds the plaintext to a fixed PowerShell DPAPI script over stdin instead of embedding it in `-Command`, Linux `secret-tool` stdin unchanged. `saveSecret` takes an injected `{ run, platform }` for tests.
- Local transfer path boundary & confirmation hardening (`lib/paths.js`, `lib/transfer-tools.js`, `lib/index.js`, `lib/routes-fs.js`, `lib/desktop-confirm.js`): `rw_download` and `rw_upload` strictly confine local paths inside the active workspace mirror, reject `..` escapes, `.git` segments, symlinks (including dangling links), non-regular upload sources, and `maxFileBytes` overflows, and `rw_upload` requires fail-closed desktop confirmation via `/desktop/confirm`.

## Client half (rewritten, `plugin-src/client/`)

- `index.js` — plugin entry: bilingual `dsh-remote` dict registration, `settings.section`「远程工作区」, both `*.directoryFlow.remote` picker occupants, and a `ctx.inject(['sidebarRightTabs'], …)` block for the `dsh-remote/explorer` + `dsh-remote/file` tab types and their `sidebar.right.pane.tab`/`sidebar.right.pane.tab.title` seats (sidebar-right is reflect-provided — never a hard inject).
- `api.js` — `/api/dsh-remote/*` fetch wrappers; `sessionId` rides query/body on every fs route so session-bound operations never fall back to the active machine.
- `RemoteFlowPane.jsx` — the picker's「远程」occupant: machine select → remote browse → `/mirror` → `onPicked(localMirror)`; kept mounted across tab switches by the owner.
- `RemoteSettingsSection.jsx` + `MachineForm.jsx` — machine CRUD incl. `~/.ssh/config` import, test/connect/clear-active, port forwards, audit tail. Secrets never leave the host; blank password fields mean "keep".
- `RemoteExplorerBody/Title` + `RemoteFileBody/Title` — sidebar explorer bound to the session's mirror via `/resolve-mirror`, plus `dsh-resource://dsh-remote/<sessionId>/<path>` file tabs with bounded preview, mtime-locked editing, and download-to-mirror.
- `styles.js` — `.dshr-*` stylesheet on `--dsw-alias-*` / `--dsw-font-mono` tokens; `build.mjs` — esbuild CJS bundle wrapped in `window.__ModuleLoader__.load`, platform seeds (`react`, `ui-primitives`) external.

## Boundaries

- Upstream `main`-branch "official Desktop" adaptation (`connection.fetch` + `dsh-app:` channel) is NOT vendored — this shell runs `dsh web`; `/dsh-remote/*` routes register on `dsh-host-webserver`. `lib/http-transport.js` keeps the dual registration untouched, so a future official-desktop host still works.
- Phone pairing uses [ChisaCode Remote](../chisacode-remote/), not this SSH plugin.
- Data lives under `$DSH_HOME/remote-workspaces` only; never `~/.dsh`.

See [desktop registration](../../src/main/dsh-remote-desktop.js) for loading and [the client entry point](plugin-src/client/index.js) for UI contributions.
