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

## 第二批改动

- MCP 按连接身份和可见工具比较工作区投影。普通变更在下一次操作开始时更新工具目录并复用其余连接。需要向 Worker 注入新的环境变量时，沿用空闲时重开的流程。
- 凭据更换、连接器禁用和权限收紧通过 IPC 回收对应连接器。项目授权按工作区匹配，同时覆盖委托 Worker。Worker 无法确认资源回收时由控制面终止该进程。投影写入失败时，数据库继续拒绝使用旧版本，控制面仍尝试回收现有连接。
- Memory 后台运行、租约、重试和用量操作由独立的事务模块处理。完成运行时，提案写入与运行结算共享原有 SQLite 事务。
- Compute 将 revision 注册和完整性校验分开。绑定时校验旧清单后补写指纹，状态查询按已记录的格式检查漂移。FilePreviewInspector 将读取与编辑分开，用请求身份隔离跨工作区的全文加载结果。

| 入口 | 第二批基线 `066e6c37` | 第二批 |
| --- | ---: | ---: |
| Memory repository 行数 | 1,506 | 1,120 |
| WorkspaceEnvironmentService 所在文件行数 | 1,372 | 1,165 |
| FilePreviewInspector 行数 | 838 | 722 |

第二批通过类型检查、lint、生产构建和前端 bundle 预算。针对性测试通过 318 项，涵盖 MCP 与会话 Worker 174 项、Memory 和科研审核 78 项、Compute 33 项、文件预览 33 项。Smoke 复跑在创建 Job 时再次遇到 Micromamba 下载 conda-forge 索引的 TLS 连接中断。

## 后续批次

- 统一科研证据引用和解析，并核对 Auto Research 历史适配。
- 继续拆分环境安装和执行请求的共享流程。
- 拆分 FileBrowser 的剩余文件树状态与文件操作、Workbench 草稿、FilePreviewInspector 的版本与溯源、AgentActivity 和 ProjectsLayout。
