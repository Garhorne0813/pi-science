# Issue #361 能力域解耦

基线为远端 `dev` 的 `a60f0394832d4cd19a84da60df273a4bdcd3a4a5`。核对时 #299、#300、#301、#346 和 #356 仍开放。基线已有 Agent Runtime 恢复与事件投影、工作区科学查看器、设置目录刷新和 SQLite 状态库，后续批次继续沿用这些实现。

## 本轮改动

- Sandbox 策略标识与工作区路径规则由 `policy-primitives.ts` 共享。后端运行时依赖循环例外从 2 条降至 0 条。架构检查加入前端 `lib` 到界面层、Science Review 到 Memory / Worker、SessionRuntime 到具体工具实现的依赖限制。
- Worker 用 Capability Registry 组合 AgentHarness 工具。工具可用条件、执行预算、委托授权、初次 MCP 发现和可选 Memory 上下文在注册层配置。会话创建、模型恢复、操作驱动和处理顺序仍由 SessionRuntime 负责。
- 项目级 MCP 工具授权变更的刷新范围限于授权所属工作区。先写入数据库授权，再生成运行投影，最后刷新 Worker。全局配置变更走全局刷新。
- WorkbenchService 负责读取、修改、删除、快照授权和幂等请求。Board、请求收据及快照访问记录在同一事务中提交。Agent 通知在提交后按写入顺序发布。发布失败后的重试可取得已提交的收据。
- Science Review 直接读取注入的会话与执行记录。应用组装层把审核结果提交给既有的待采纳队列。
- Notebook 操作通过原生 AgentHarness 工具调用控制面，移除旧 Extension 注册。FileBrowser 的搜索请求与 Git 状态投影各自拥有生命周期，文件树的虚拟化与行状态仍在原组件中维护。

## 对比

| 指标 | 基线 | 本轮 |
| --- | ---: | ---: |
| 后端循环依赖例外 | 2 | 0 |
| SessionRuntime 行数 | 1,451 | 1,128 |
| Workbench HTTP 路由行数 | 351 | 105 |
| FileBrowser 行数 | 1,495 | 1,370 |
| 项目级授权修改影响的工作区 | 全部已加载工作区 | 授权所属工作区 |

行数按 `wc -l` 统计单文件。能力注册、Workbench 事务和文件浏览器逻辑转移到了各自模块，因此表中行数只反映入口集中度。

## 验证

- 类型检查、lint、架构门禁、生产构建与前端 bundle 预算通过。Skill 套件 48 项通过。
- MCP 项目级刷新、Workbench、Science Review 与 Notebook 操作共 12 项针对性测试通过。FileBrowser 搜索和批量上传测试共 6 项通过。
- 配置 Cloud 中的 `socat` 和 `ripgrep` 路径后，真实 Linux 沙箱的 seccomp、Bash 和 MCP 隔离用例各通过 1 项。SessionRuntime 套件 68 项通过、1 项跳过，MCP Worker 套件 14 项通过。
- Smoke 通过网关健康检查、Kernel 状态和设置接口。创建 Job 时，Micromamba 获取 conda-forge 索引遇到 TLS 连接中断，Job smoke 返回 HTTP 500。
- 全量并行测试出现运行时、HTTP 和前端用例失败。两项 Bash 相关用例在干净 dev 基线的复跑中也出现失败，在本轮修改后的 SessionRuntime 单套件中通过。

## 后续批次

- 细化全局 MCP 变更的影响范围，并在操作边界更新连接投影。验证活动操作中的凭据撤销及权限收紧。
- 独立管理 Memory 的后台运行与租约，统一科研证据引用和解析，核对 Auto Research 历史适配。
- 拆分环境注册、安装和完整性验证。继续使用现有环境 revision 与执行记录。
- 拆分 FileBrowser 的剩余文件树状态与文件操作，以及 Workbench 草稿、FilePreviewInspector、AgentActivity 和 ProjectsLayout。
