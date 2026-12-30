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

## 发布顺序

首次引入两端检查时，先合入桌面端检查脚本，再用云端 CI 校验生产 Dockerfile。
云端构建脚本的 --push 在本机加载并验收同一镜像，复核标签后才推送。
更新沙箱并核对部署摘要后，将桌面仓库 Actions 变量 WISLE_PRODUCTION_SANDBOX_IMAGE
设为 ghcr.io/组织/镜像@sha256:完整摘要，授予工作流读取该包的权限。
桌面发布会重新拉取该摘要并执行验收。缺少摘要、镜像清单或通过结果时停止发布。
