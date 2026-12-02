# Pi Science MCP 管理实现

MCP 配置与策略由 Node 控制面管理，React 设置页提供 connector、凭据绑定、项目工具覆盖和健康状态入口。Worker 使用官方 MCP SDK 执行连接和工具调用。当前运行架构见[架构说明](../architecture.zh-CN.md)。

## 配置与凭据

connector 定义、启用策略、include/exclude、确认策略和凭据引用由控制面投影为工作区的 `mcp-runtime.json`。快照保存引用；环境变量和 managed credential 在所属 Worker 内按 connector 解析，不把整个 Worker 凭据环境传给 stdio 子进程。

stdio 使用普通工具环境白名单及 connector 自身绑定。受信任的内置网络工具可使用专门的代理/CA 配置。HTTP/SSE 使用受控 fetch、绑定 header 和 endpoint 网络策略。

## 能力范围

`allowedTools` 未指定时，初始化所有配置的 connector。显式空列表或仅包含非 MCP 工具时跳过 discovery。

允许 `mcp__foo__bar` 时，在解析 env/header 凭据前选出匹配 connector；只连接该范围内的服务。初始化和 `listTools` 属于 connector 协议操作，因此会读取该服务的工具目录；只有完整工具名在能力列表中且通过 managed include/exclude 策略的工具才会注册到 Harness。其他 connector 不解析凭据、不启动进程、不连接网络。

Worker 工具能力不会覆盖控制面禁止的工具，也不会跳过现有用户确认策略。能力限制同时作用于工具发现和模型可见工具集。

## 生命周期与错误

`AgentMcpTools` 拥有每个 Worker 的 SDK clients，支持 stdio、Streamable HTTP、SSE 和 Unix socket。发现阶段共享有界期限；初始化、工具目录或凭据错误记录为 connector diagnostics。Worker 关闭会清理已打开 clients。

工具请求使用 connector 的请求期限和 operation 取消信号。需要确认的工具通过 `InteractionBridge` 请求浏览器授权；拒绝不会发起实际工具调用。用户交互等待不计入 operation 无进展期限。

## 验证

回归覆盖 SDK 连接与工具调用、stdio 环境隔离、HTTP 网络策略、确认拒绝、发现预算、能力范围、凭据解析和关闭。只允许一个工具的真实 stdio fixture 同时配置其他 stdio/HTTP connector，验证它们不被启动或解析凭据。

测试不能替代全部真实第三方 connector、OAuth 服务和传输组合的端到端验收。新增 connector 应结合自身认证和网络要求验证。
