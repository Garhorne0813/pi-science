<div align="center">
  <img src="frontend/src/assets/hero.png" alt="Pi-Science" width="128" />
  <h1>Pi-Science</h1>
  <p><strong>面向可复现科研的开源 AI 工作台。</strong></p>
  <p>在一个工作区内查找文献、运行实验、查看科学数据并积累研究知识。</p>
  <p>
    <a href="README.md">English</a> ·
    <a href="#快速开始">快速开始</a> ·
    <a href="#核心功能">核心功能</a> ·
    <a href="docs/README.md">文档</a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="MIT 许可证" />
    <img src="https://img.shields.io/badge/Node.js-%E2%89%A524.16-339933?logo=nodedotjs&logoColor=white" alt="Node.js 24.16+" />
    <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-555" alt="macOS、Linux 和 Windows" />
  </p>
</div>

## 从对话到科研实践

科研需要查找可靠的来源、运行分析、检查结果，并保留支撑结论的证据。

Pi-Science 将这些工作集中到一个在本地运行、可扩展的工作区。你可以在自己的项目文件、科学计算环境和研究工具中与 AI 智能体协作，随时查看结果背后的代码、来源和产物。

**提问 → 检索 → 计算 → 核验 → 积累知识**

## 核心功能

- **科研 AI 智能体。** 并行开展多场对话，每场对话使用独立的智能体会话，支持工具调用、子智能体和可扩展技能。用 Auto Research 探索研究问题、比较候选实验方案，并按任务设定的标准评估结果。
- **文献与科学数据检索。** 搜索论文和公共科学数据库，查看记录的引用片段，并追溯原始来源。
- **科学计算。** 在持久化会话内核中运行 Python 和 R，使用 Jupyter Notebook，管理带版本的 Micromamba 环境。在对话旁查看表格、图表和生成的文件。
- **结果复现。** 查看执行记录、生成产物的代码、环境版本、产物哈希和来源记录。比较不同版本的产物，回看生成它们的运行记录。
- **人工审核的研究记忆。** 跨会话保留有用的知识，记录来源和版本历史，并按作用域召回。科学主张只有在对应版本获批后才会参与自动召回，结论仍需独立核验。
- **可扩展的科研工作区。** 打开现有项目文件夹，预览科学文件，连接 MCP 服务器，编写技能，并配置模型提供商，也可使用受支持的本地端点。

## 快速开始

### 环境要求

- Git，以及自带 npm 的 Node.js **24.16+**。安装器会自动准备仓库锁定版本的 pnpm。
- 可用的 LLM API 密钥，或已配置的兼容端点，例如 Ollama 或 LM Studio。
- Linux / WSL 需要 `ripgrep`、`socat` 和 `bubblewrap`，且系统支持创建隔离命名空间。
- 原生 Windows 需要 PowerShell **5.1+**。

使用科学计算功能时，Pi-Science 会按需配置 Python、R 和 Micromamba 环境。

### 安装

```bash
git clone -b dev https://github.com/Garhorne0813/pi-science.git
cd pi-science
```

以下命令会安装当前开发分支，并以生产模式启动。

**macOS / Linux / WSL**

```bash
# Debian / Ubuntu / WSL（Ubuntu）请先安装 Linux 依赖：
# sudo apt-get install ripgrep socat bubblewrap

bash scripts/dev.sh
```

**原生 Windows**

```powershell
powershell -File scripts/install.ps1
powershell -File scripts/start.ps1
```

打开 [http://127.0.0.1:8787](http://127.0.0.1:8787)，完成以下设置。

1. 在 **设置 → 模型连接** 中连接模型提供商。
2. 在 **设置 → Agent 行为** 中选择默认模型。
3. 打开项目文件夹并开始对话。

Paper Search 默认启用。其他科研连接器可在 **设置 → MCP 连接器** 中启用。

安装后，运行 `pi-science` 启动应用，运行 `pi-science doctor` 检查启动条件，运行 `pi-science stop` 停止服务。用 `pi-science help` 查看其他命令。

更新前请备份应用状态和工作区数据。恢复到旧版本时，数据库需要使用兼容的备份。各平台的故障排查、更新和备份步骤见[安装与部署](docs/deployment.zh-CN.md)。

## 开展第一次研究

在新工作区中试试这条提示词。

> 找五篇关于蛋白质结构预测的论文，比较它们使用的方法、数据集和报告的结果。引用原始来源，将对比结果保存为 CSV 文件。只对指标可比的结果使用 Python 绘图，并说明比较的局限。

配置好模型、论文检索和 Python 环境后，可以用这个任务体验 Pi-Science 的典型工作流程。

1. **检索** — 查找文献并收集证据。
2. **计算** — 整理发现并运行分析。
3. **查看** — 检查引用、生成的文件和图表。
4. **核验** — 审阅执行记录、代码和产物来源。
5. **沉淀** — 审核有价值的发现，再将其纳入研究记忆。

请人工核验智能体的输出和科研结论。更复杂的研究流程见 [Auto Research](docs/auto-research.md)。

## 科研生态

Pi-Science 内置 **18 个科研 MCP 连接器，共提供 85 个工具**，可访问 PubMed、arXiv、Crossref、OpenAlex、RCSB PDB、AlphaFold DB、UniProtKB、Ensembl 和 PubChem 等公共资源。

以下科研文件可直接在浏览器中预览。

| 领域 | 部分支持格式 |
| --- | --- |
| 分子结构 | PDB、CIF、SDF、MOL2、XYZ、SMILES |
| 天文学 | FITS |
| 基因组学 | BED、GFF、GTF、VCF |
| 材料科学 | EIGENVAL、DOSCAR |
| 3D 模型 | STL、OBJ、PLY、glTF、GLB |
| 数据与文档 | CSV、TSV、PDF、DOCX、XLSX、PPTX |

可以通过自定义 MCP 连接器、模型提供商、技能和项目指令适配不同研究领域。详见[联网与 MCP](docs/web-access-mcp.md)和[技能编写](docs/skill-authoring.md)。

## 系统架构

```mermaid
flowchart LR
    UI[浏览器工作台] -->|REST / SSE| CP[Node 控制面]
    CP -->|IPC| W[Agent Core Worker 进程]
    W --> H[AgentHarness / pi-ai]
    H --> S[(持久化会话)]
    CP --> K[Python / R 内核]
    CP --> M[记忆服务]
    M --> DB[(SQLite)]
```

AgentHarness 管理智能体执行和持久化会话。Node 控制面管理彼此隔离的会话 Worker，协调科学计算和记忆服务，并提供 React 工作台。详见[系统架构](docs/architecture.zh-CN.md)。

## 隐私、安全与数据归属

Pi-Science 在本地运行，直接使用普通项目文件夹。模型调用、内置联网功能、科学检索和已配置的连接器可能向外部服务发送数据。启用 AI 会话标题后，应用也可能把对话片段发送给已配置的默认模型。

工作区访问、工具权限和执行隔离由运行时与平台配置控制。处理敏感研究数据前，请检查这些设置。默认部署绑定到本机回环地址，适用于本机单用户访问。

详见[数据归属](docs/architecture.zh-CN.md#持久化与数据归属)、[通用沙箱](docs/universal-sandbox.md)和[统一记忆](docs/unified-memory.md)。

## 文档

| 指南 | 内容 |
| --- | --- |
| [安装与部署](docs/deployment.zh-CN.md) | 安装、诊断、更新和恢复 |
| [模型配置](docs/model-config-native.md) | 提供商、凭据和本地模型端点 |
| [Auto Research](docs/auto-research.md) | 科研工作流程和评估 |
| [统一记忆](docs/unified-memory.md) | 审核、召回、保留和迁移 |
| [联网与 MCP](docs/web-access-mcp.md) | 连接器、权限和联网工具 |
| [技能编写](docs/skill-authoring.md) | 自定义科研技能 |
| [系统架构](docs/architecture.zh-CN.md) | 运行时、持久化和进程边界 |

[完整文档索引 →](docs/README.md)

## 开发与贡献

欢迎提交 Issue 和 Pull Request。安装依赖后，运行 `pi-science start --dev` 启动开发环境。提交前请运行相关测试和检查。

```bash
pnpm test
pnpm typecheck
pnpm lint
pnpm build
```

修改运行时行为时，请补充相应的回归测试。冒烟测试、前端验收测试和质量检查见[开发验证](docs/development-quality.md)。

## 许可证

Pi-Science 采用 MIT 许可证发布。
