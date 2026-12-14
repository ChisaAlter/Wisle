# Wisle Cloud (dsh-cloud)

Wisle runs local DSH sessions without a cloud account. Signing in to a hosted or self-hosted server makes cloud workspaces and paired devices available. Model credential sync is a separate, opt-in setting.

## Where a conversation runs

- **New conversation:** the composer target selector chooses the environment. A local checkout, an SSH workspace and a cloud sandbox have different files and tools. Cloud execution that uses a local worktree still depends on that device.
- **Existing conversation:** the session menu and header offer handoff actions for supported targets. A transfer request is not confirmation that the destination has started work.
- **Session copy:** exporting or importing a bundle creates an independent copy. It does not keep two conversations in sync or install the source environment's plugins.

## Integration points

The [desktop loader](../../src/main/dsh-cloud-desktop.js) mounts the [host plugin](lib/index.js), which registers `cloudStatus`. The [client entry](client-src/index.js) registers account settings, model controls, session badges and overlays through DSH slots. [HybridExecutionUi](client-src/HybridExecutionUi.js) supplies the selector in `conversation.composer.dock.leading` and handoff actions in `conversation.session.header.actions`.

[Transport setup](client-src/multiplexer-boot.js) connects the cloud transport and file uploads when a signed-in account has an active proxy. Edit [client-src](client-src/) and run `node vendor/dsh-cloud/scripts/build.mjs` from the repository root to regenerate the client.
