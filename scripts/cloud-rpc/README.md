# 云端 RPC 兼容性验收

桌面端和 Wisle-Cloud 各自执行检查。两端的 rpc-contract.json 和 rpc-signature.mjs 必须一致。
desktop-api.json 记录非实验性控制器生成的接口。新增或修改方法时，先审查调用方是否会走云端，
再更新基线。云端必需的方法要在旧版控制器上验证。可选方法要声明能力位和可用的旧方法，
并为能力缺失、明确不支持、已支持三种情况补测试。权限、超时和业务失败不得触发第二次创建。
协议发生变化时更新 revision 和桌面端 package.json 的 wisleHarnessBuild。

## 验收环境

使用仓库 .nvmrc 指定的 Node，安装两个仓库的依赖并构建云端服务。默认相邻目录为
Wisle 和 Wisle-Cloud，可通过 WISLE_DESKTOP_ROOT 和 WISLE_CLOUD_ROOT 指定路径。
在桌面仓库执行以下命令。镜像须提前拉取，WISLE_SANDBOX_IMAGE 取完整仓库摘要或本机镜像 ID。

```sh
npm run setup:harness
node vendor/deepseek-harness/apps/web/node_modules/playwright/cli.js install chromium
npm run check:cloud-rpc -- --cloud --published
npm run test:cloud-image
```

镜像内探针检查清单、健康声明、创建、请求重放、会话快照和项目归属。渲染器测试覆盖项目迁移、
新建会话和首条消息落盘。旧版渲染器用例模拟接口缺失的 404 和仅含 ID 的回执。
测试使用临时空间和回环模型地址，不验证真实模型回复。需使用同机 Docker 引擎以访问回环端口。

## 镜像验收模式：manifest 与 legacy

`npm run test:cloud-image` 依次运行 `scripts/cloud-rpc/test-image.mjs`（容器内 RPC 探针）和
`scripts/cloud-rpc/test-desktop.mjs --image`（真实桌面渲染器/控制面对接镜像沙箱）。镜像内探针有两种模式：

- **manifest 模式（默认，正式目标）**：镜像内必须存在 `/opt/wisle/harness/rpc-manifest.json`，探针核对其
  `revision`、`capabilities`（及 `session/ensureBlank` 适配器回退）与 `/healthz` 的 `sessionRpc` 一致，且包含全部
  必需 RPC 方法；随后继续执行 `legacy-create`、`unadvertised`、`current` 三组会话创建/回退/重放/快照验证。
  不传 `--legacy-image` 且 `WISLE_RPC_LEGACY_IMAGE` 非 `1` 时即为该模式，缺清单会直接报
  `Missing image RPC manifest` 失败。**新构建的沙箱镜像都必须以该模式验收。**
- **legacy 模式（仅用于存量无清单镜像的过渡兼容）**：按旧 `Dockerfile.sandbox` 构建的 pinned 生产沙箱镜像
  不包含 `rpc-manifest.json`，使用 legacy 模式仅跳过「缺清单文件」这一项断言，其余引擎非 stub、非 root、
  `cloud_sandbox` 模式以及会话创建、`ensureBlank` 回退、快照和项目归属检查全部保留。镜像将来补齐 `rpc-manifest.json`
  后，探针在 legacy 模式下也仍会校验清单内容，不会忽略已有清单。
  启用方式二选一：
  - `WISLE_RPC_LEGACY_IMAGE=1 npm run test:cloud-image`（同时驱动 `test-image.mjs` 与整条验收命令，推荐用于工作流）；
  - `node scripts/cloud-rpc/test-image.mjs --legacy-image && node scripts/cloud-rpc/test-desktop.mjs --image`。
  注意：**不要**用 `npm run test:cloud-image -- --legacy-image`：npm 会把参数追加到整条 `&&` 命令末尾，
  `--legacy-image` 只会传给 `test-desktop.mjs`，`test-image.mjs` 仍按 manifest 模式运行。
  `test-image.mjs --help` 可查看同样说明。

### 桌面端到端（`test-desktop.mjs --image`）按目标能力断言

`desktop-switch-e2e.test.js` 的「new conversation in a cloud project」包含 `legacy`（模拟已发布控制器缺
`session/ensureBlank` 且 `session/create` 只回 ID）与 `current`（真实请求目标沙箱）两组用例。`legacy` 用例固定期望
一次 `ensureBlank` 探测加一次 `session/create` 回退；`current` 用例不再硬编码「必然原生支持 `ensureBlank`」：

- `test-desktop.mjs --image` 先用一次性只读容器读取目标镜像的 `/opt/wisle/harness/rpc-manifest.json`（无清单则视为
  未声明能力），按与探针一致的公式 `capabilities.ensureBlank || adapters.includes('session/ensureBlank')` 计算目标
  `ensureBlank` 能力，经环境变量 `WISLE_IMAGE_ENSURE_BLANK`（`'1'` 或 `'0'`）传给测试；计算结果和是否覆盖会打印在日志中。
- `WISLE_IMAGE_ENSURE_BLANK` 为 `'1'` 或未设置（默认与原生支持路径）：严格断言只发生一次 `session/ensureBlank`、无
  `session/create` 回退；随后用相同 `operationId` 重放两次 `session/ensureBlank`，要求返回同一 `sessionId` 且工作区会话数不变。
- `WISLE_IMAGE_ENSURE_BLANK` 为 `'0'`（目标未声明或声明 `ensureBlank: false`，例如 `0.3.0-rc.4` 生产沙箱）：
  严格断言恰好一次 `session/ensureBlank` 探测加一次 `session/create` 回退（顺序、次数、workspaceId 全匹配）；
  随后严格验证幂等与无重复建会话：路由器对已不可用的 `ensureBlank` 已记忆化（再次触发返回
  `gateway/method-unavailable` 且上游 RPC 调用次数零增长），以及用相同 `sessionId` 重放 `session/create`
  仍复用同一空白会话，最终工作区会话集合完全不变。`legacy` 用例同样执行这组幂等检查。
- 外部显式设置 `WISLE_IMAGE_ENSURE_BLANK=1` 或 `=0` 只用于覆盖测试/负面对照（例如验证目标不支持时开启严格单发断言
  必然失败），其他值直接报错。**未设置该变量时 `current` 默认严格按 `ensureBlank: true`（单次 `ensureBlank`）断言**，
  与镜像改造前的原审计完全一致——绝不因未传变量而隐式接受回退；只有 `test-desktop.mjs --image` 从镜像清单推导出
  `ensureBlank` 为假或显式指定 `=0` 时才允许 `[ensureBlank, create]` 回退序列。

当前 `build-release.yml` 的 `production-image` 作业显式设置 `WISLE_RPC_LEGACY_IMAGE: '1'` 调用
`npm run test:cloud-image`，是因为当前 pinned `WISLE_PRODUCTION_SANDBOX_IMAGE` 仍是无 `rpc-manifest.json`
的存量镜像。未来切回默认 manifest 模式的步骤：

1. 云端在镜像构建中生成 `/opt/wisle/harness/rpc-manifest.json` 并由 `/healthz` 真实上报 `sessionRpc`，且云仓
   `docker/wisle-sandbox-plugin/` 提供与桌面字节一致的 `rpc-contract.json` 与 `rpc-signature.mjs`；新镜像在本机
   以默认模式（不设置 `WISLE_RPC_LEGACY_IMAGE`、不传 `--legacy-image`）通过 `npm run test:cloud-image`。
2. 经单独发布/运维授权构建并推送新镜像，核对本机预验收后，把 Actions 变量 `WISLE_PRODUCTION_SANDBOX_IMAGE`
   更新为新镜像的固定 `sha256:` 摘要（不要改为可变 tag）。
3. 从 `build-release.yml` 的 `production-image` 删除 `WISLE_RPC_LEGACY_IMAGE: '1'` 环境变量（让
   `npm run test:cloud-image` 恢复默认 manifest 模式），同步更新 `ci-scope.test.mjs` 对应该环境变量的断言。
   `runtime-probe.mjs` 中的 manifest 检查逻辑始终保留，不删除。

## 发布顺序

首次引入两端检查时，先合入桌面端检查脚本，再用云端 CI 校验生产 Dockerfile。
云端构建脚本的 --push 在本机加载并验收同一镜像，复核标签后才推送。
更新沙箱并核对部署摘要后，将桌面仓库 Actions 变量 WISLE_PRODUCTION_SANDBOX_IMAGE
设为 ghcr.io/组织/镜像@sha256:完整摘要，授予工作流读取该包的权限。
桌面发布会重新拉取该摘要并执行验收。缺少摘要、所选验收模式未通过（manifest 模式缺清单，或 legacy 模式其他探针失败）时停止发布。
