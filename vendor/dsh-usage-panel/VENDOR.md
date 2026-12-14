# Vendored dsh-usage-panel

The [desktop loader](../../src/main/usage-panel-preset.js) mounts the built-in panel even when user plugins are disabled. Keep the package and its runtime dependency `zod` available during recovery.

- Source: https://github.com/AlfredChaos/dsh-usage-panel
- Upstream commit: `12ac109bc6213bdbca539e3199e7338fcac020ed`
- npm version: `0.2.0`
- License: MIT (`LICENSE`)

## Desktop integration

- The settings section `usage-stats` uses the host locale, theme, buttons and menus. The client bundle resolves React and UI primitives through the host loader. The Host registers the loopback RPC channel `/usage-stats` with the caller's scoped web server.
- The [projection](src/host/projection.ts) uses `stateSchema` and `wire`. On a cache miss, [the scanner](src/host/index.ts) reads `sessionQuery.observeSession(id)` and releases the observation after reading its projections. An absent projection stays pending. If registration fails, the [full scan](src/host/scan.ts) uses `readSession` with the same reducer. See [loading behavior](README.md#loading-behavior) for refresh and cache timing.
- Session and project rankings page through the same completed index. The composer and settings panel share `ui-conversation.sessionCostPrices`. [Legacy import](src/host/legacy-billing-import.ts) preserves existing settings and clears the old record only after a successful write. Flat prices need equal peak and off-peak columns because the composer derives a discount when the second column is missing. See [costs and pricing](README.md#costs-and-pricing).

## Session logs

Statistics only read session logs. The user can choose **Repair** for the [current failed list](src/client/StatsSection.tsx). The panel submits one `repair.session` request per entry in sequence. The Host checks each ID against the scan results and saves a timestamped backup before replacing the file.

[Session repair](src/host/session-repair.ts) uses the bundled [storage row decoder](src/host/storage-rows.ts). For v4 it expands packed rows and restores continuous sequence numbers. For v3 it preserves sequence references for the host migration. A newer format or failed rebuild leaves the source untouched.
