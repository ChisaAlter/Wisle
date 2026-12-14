# Task control in Wisle

[task-control-overlay.js](../../src/main/task-control-overlay.js) mounts the [task control plugin](README.md) on every `dsh web` start, including `--skip-user-plugins`. It uses a desktop-owned `desktop-task-control.patch.yml` overlay and leaves the profile’s `cordis.patch.yml` untouched. Missing or damaged plugin files prevent startup even when user plugins are skipped.

Upstream seams consumed (do not casually re-shape):

- `connection/request` waterfall + `webServer.register/registerUpgrade/
  registerFallback` — HTTP/WS admission gates (`packages/host/webserver`,
  `packages/client/connection`).
- `sessionController.resolveAgent` / `jobs.start` — the chokepoints Schedule
  runtime, IM channels, and Typert lookups all pass through.
- `schedule.catalog()` + `schedule.runtime.requestDrive()` — inspection and
  post-unlock re-drive of refused due deliveries.
- `workspace/session-activity` — parity with upstream quit-inspection for
  loaded-session reminders.
