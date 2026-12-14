# 用量与费用统计

[桌面集成](VENDOR.md)记录鲸屿相对上游的改动。[统计与计价](README.zh-CN.md#数据来源)说明用户看到的数值。

- Host 和客户端共用 [RPC 契约](src/shared/contract.ts)。保留本机通道、设置入口和机器可读的错误码，文案由客户端翻译。
- 改记账时让投影与全量扫描共用 [事件折叠逻辑](src/host/projection.ts)。关注继承事件去重、流式用量替换和统计日期边界。
- 修改历史记录导入或日志修复时，验证写入失败后仍能读取原始数据。修复范围和备份顺序见[会话日志](VENDOR.md#session-logs)。
- 在本目录用 `npm test` 和 `npm run typecheck` 检查实现。桌面加载 `lib/`，源码改动后的构建和登记方式见[内置模块索引](../README.md)。
