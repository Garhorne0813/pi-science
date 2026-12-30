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

## 第三批改动

- 将科研证据引用契约和工作区解析移出 Memory。消息、会话、运行、文件和产物版本按已有授权和校验规则解析。科研审核通过证据模块读取缓存的引文核验和会话执行记录，保留两类记录各自的语义。
- 将候选执行授权交给 Sandbox。Auto Research 历史候选适配由运行时组装时注入，常规委托继续使用显式选择或继承授权。
- 将 Conda 和 wheel 安装、依赖约束及解释器探测移至 Environment Provisioner。环境服务继续负责安装锁、revision 状态、完整性和失败恢复。
- Workbench 将草稿、幂等保存、冲突处理及远端同步归入 React hook，面板布局由纯函数计算。AgentActivity 通过独立投影派生可见叙述、执行轨迹与失败计数。
- 架构检查约束科研证据模块和子智能体调度的依赖方向。

| 入口 | 第三批基线 `601a1c44` | 第三批 |
| --- | ---: | ---: |
| WorkspaceEnvironmentService 所在文件行数 | 1,165 | 1,033 |
| Subagent dispatch 行数 | 714 | 672 |
| Workbench 组件行数 | 1,013 | 840 |
| AgentActivity 组件行数 | 700 | 664 |

## 第四批改动

- Auto Research 的执行委托统一使用显式沙箱选择或继承的 grant。删除了根据研究预算和 Candidate ID 推导目录的适配器。新提交的仅含 Candidate ID 的任务会在登记前被拒绝，恢复也不会为这类任务重新生成权限。已提交的子任务结果仍可查看。
- 子智能体调度直接使用已解析的任务记录。沙箱签发 grant 时先检查父级目录范围，再解析目录；解析后路径改变时按实际路径重新确认权限。持久化 grant 只接受当前格式。
- ProjectsLayout 将跨工作区的检查器关闭流程交给独立 hook。离开工作区时由同一个 Router blocker 协调页面确认、保存、丢弃与取消。

## 第五批改动

- 共用 DOI 和 arXiv 的来源标识及快照版本解析。Memory 的引文证据从工作区已缓存的全文固定版本和摘要，验证时读取对应的已记录版本。全文供应商仍按各自支持的格式取回材料。
- 已发布产物和 Workbench 使用显式的路径与摘要引用。历史清单缺少快照时，首次读取会在工作区路径和发布摘要校验通过后，将原始字节固化为不可变快照。
- Job 和 Notebook 共用环境解析。移除 Job 文件账本和环境 JSON 注册表，统一由 SQLite 保存。未启动即结束的 Job 仍会出现在 Execution Ledger；新迁移修补旧投影中的空启动时间字段。Kernel 因客户端断开取消时，在同一 Ledger 中记录取消结果。
- 删除无调用方的 `PI_SCIENCE_NODE_COMPUTE` 和 `PI_SCIENCE_NODE_WORKSPACES`。仍控制实际路由注册的开关继续生效。
- FileBrowser 拆分可复用的文件树投影、文件操作和上传生命周期。FilePreviewInspector 的历史与对比共用一个面板状态。Workbench 的 viewer 探测、休眠与重新加载由面板组件管理。

| 入口 | 第四批末 `81714f6d` | 第五批 |
| --- | ---: | ---: |
| JobCoordinator 所在文件行数 | 1,155 | 826 |
| 环境 registry 文件行数 | 89 | 25 |
| FileBrowser 行数 | 1,370 | 1,226 |
| Workbench 组件行数 | 840 | 693 |

第五批的 Memory、Notebook 和 Workbench 浏览器验收通过。Notebook 在隔离的本地验收服务中使用预置 Python 环境，两次执行共享同一个 Kernel，关闭预览后 Kernel 继续存活。Workbench 在实时文件变更后仍读取 Board 固定的数据版本。SSE 连接预算、Linux Bubblewrap 和 CodeQL 通过；CodeQL 对 PR 无新增告警。
