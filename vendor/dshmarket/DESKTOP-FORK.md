# dshmarket 与鲸屿插件市场

本目录只保留 [dsh-market](https://github.com/dsh-market/dsh-market) 的 [MIT 许可与版权声明](LICENSE)、包标记和本说明。鲸屿的安装目标解析参考了该项目的 `installTargetFor` 语义，不打包或加载 `dshmarket` 插件。

鲸屿的「设置 → 市场」由 [ui-settings-market](../deepseek-harness/packages/client/ui-settings-market/) 注册。主进程负责[读取目录](../../src/main/marketplace-catalog.js)和[安装与卸载](../../src/main/marketplace-install.js)。
