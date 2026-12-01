# Agent Core 会话持久化

Pi Science 使用 Agent Core SDK 和独立 Worker。当前会话由 `JsonlSessionRepo` 管理，归属和删除标记由会话 registry 保存。旧开发数据的备份和初始化步骤见[开发数据说明](development-reset.md)。

## 运行监督和工具能力

会话 watchdog 默认每 60 秒检查 Worker。除 IPC 失败、运行故障和事件丢失外，当前 operation 连续 15 分钟没有模型、工具、压缩或重试进展，也会触发强制终止并从持久检查点恢复；成功读取状态不算进展。`PI_SCIENCE_OPERATION_NO_PROGRESS_MS` 可调整无进展期限，长时间静默的合法工具应设置更长期限；等待用户问卷或权限确认的时间不计入。`PI_SCIENCE_EVENT_WATCHDOG_MS` 控制检查间隔，非正值会关闭 watchdog。连续恢复最多三次，再次卡住会停止 Worker、报告终止自动恢复的错误，并保留检查点供显式重新打开会话重试。

Worker 的 `allowedTools` 是精确工具能力列表。显式空列表或仅包含 `read`、`subagent` 等非 MCP 工具时，跳过整个 MCP discovery，不启动 connector、不建立连接，也不读取 connector 凭据。未限制工具时初始化所有配置的 MCP connector。明确允许 `mcp__foo__bar` 时，只解析并连接匹配的 connector，再按完整工具名与控制面的 include/exclude 策略过滤；其他 connector 的凭据不会被解析。
