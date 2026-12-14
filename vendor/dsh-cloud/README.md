# Wisle Cloud (dsh-cloud)

Wisle runs local DSH sessions without a cloud account. Signing in to a hosted or self-hosted server makes cloud workspaces and paired devices available. Model credential sync is a separate, opt-in setting.

## Where a conversation runs

- **New conversation:** the composer target selector chooses the environment. A local checkout, an SSH workspace and a cloud sandbox have different files and tools. Cloud execution that uses a local worktree still depends on that device.
- **Session copy:** choose **Transfer Session → Copy session to Cloud** in the session menu. Keep the cloud session ID or session copy ID on the receipt. On another device, select the same server and space, choose **Copy session to Local**, and enter one of those IDs. The copy includes history and attachments. It does not transfer execution, install plugins or stay in sync.
- **Repository snapshot:** use the separate snapshot ID to retrieve repository files. A saved snapshot is not a running task. The source conversation stays on its original machine.
- **Delegated report** — Choose a node with `report` and `read-only` capabilities and review the Space, task and cost before confirming. A report needs no local checkout. After a disconnect, the desktop looks up the original dispatch when you return to the same account and Space. The resume deadline applies to a new attempt after a confirmed pause.

## Integration points

The [desktop loader](../../src/main/dsh-cloud-desktop.js) mounts the [host plugin](lib/index.js), which registers `cloudStatus`. The [client entry](client-src/index.js) registers account settings, model controls, session badges and overlays through DSH slots. [HybridExecutionUi](client-src/HybridExecutionUi.js) supplies the selector in `conversation.composer.dock.leading` and handoff actions in `conversation.session.header.actions`.

[Transport setup](client-src/multiplexer-boot.js) connects the cloud transport and file uploads when a signed-in account has an active proxy. Edit [client-src](client-src/) and run `node vendor/dsh-cloud/scripts/build.mjs` from the repository root to regenerate the client.
