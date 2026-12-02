<div align="center">
  <img src="frontend/src/assets/hero.png" alt="Pi-Science" width="128" />
  <h1>Pi-Science</h1>
  <p><strong>An open-source AI workbench for reproducible scientific research.</strong></p>
  <p>Discover literature, run experiments, inspect scientific data, and build research knowledge — in one workspace.</p>
  <p>
    <a href="README.zh-CN.md">简体中文</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#features">Features</a> ·
    <a href="docs/README.md">Documentation</a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="MIT License" />
    <img src="https://img.shields.io/badge/Node.js-%E2%89%A524.16-339933?logo=nodedotjs&logoColor=white" alt="Node.js 24.16+" />
    <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-555" alt="macOS, Linux and Windows" />
  </p>
</div>

## Research beyond the chat window

Scientific research is more than asking questions and generating answers. It involves finding reliable sources, running analyses, examining results, and preserving the evidence behind a conclusion.

Pi-Science brings these activities together in a locally running, extensible research workspace. Work with AI agents alongside your own files, scientific computing environments, and research tools — while keeping the code, sources, and artifacts behind your results available for inspection.

**Ask → Discover → Compute → Verify → Build knowledge**

## Features

- **Scientific AI agents.** Work across concurrent conversations with independent agent sessions, tool calls, subagents, and extensible skills. Use Auto Research to explore questions, compare experimental candidates, and evaluate results with task-specific criteria.
- **Literature and scientific discovery.** Search papers and public scientific databases, inspect recorded citation passages, and trace references back to their sources.
- **Scientific computation.** Execute Python and R in persistent session kernels, work with Jupyter notebooks, and manage versioned Micromamba environments. Inspect tables, plots, and generated files alongside your conversation.
- **Reproducible results.** Inspect execution records, generating code, environment revisions, artifact hashes, and provenance. Compare artifact versions and revisit the runs that produced them.
- **Human-reviewed research memory.** Preserve useful knowledge across conversations with source attribution, scoped recall, version history, and review. Scientific claims require approval of the exact version before automatic recall; approval is not scientific validation.
- **An extensible research workspace.** Open ordinary project folders, preview scientific file formats, connect MCP servers, author skills, and configure your preferred model provider, including supported local endpoints.

## Quick Start

### Requirements

- Git and Node.js **24.16+** with npm (the installer bootstraps the pinned pnpm version).
- An LLM API key or a configured compatible endpoint, such as Ollama or LM Studio.
- Linux / WSL: `ripgrep`, `socat`, and `bubblewrap`, with working sandbox namespaces.
- Native Windows: PowerShell **5.1+**.

Python, R, and Micromamba environments are provisioned on demand for scientific computation.

### Installation

```bash
git clone -b dev https://github.com/Garhorne0813/pi-science.git
cd pi-science
```

The commands below install and run the current development branch using the production launcher.

**macOS / Linux / WSL**

```bash
# On Debian / Ubuntu / WSL (Ubuntu), install the Linux prerequisites first:
# sudo apt-get install ripgrep socat bubblewrap

bash scripts/dev.sh
```

**Native Windows**

```powershell
powershell -File scripts/install.ps1
powershell -File scripts/start.ps1
```

Open [http://127.0.0.1:8787](http://127.0.0.1:8787), then:

1. Connect a model provider in **Settings → Model connections**.
2. Choose your default model in **Settings → Agent behavior**.
3. Open a project folder and start a conversation.

Paper Search is enabled by default. Additional scientific connectors can be enabled in **Settings → MCP connectors**.

After installation, use `pi-science` to start the app, `pi-science doctor` to diagnose prerequisites before startup, and `pi-science stop` to stop its services. Use `pi-science help` for other commands.

See the [installation and deployment guide](docs/deployment.md) for platform-specific troubleshooting, updates, and backups. Back up application state and workspace data before updating; a Git downgrade alone cannot undo database migrations.

## Your first research session

Try this prompt in a new workspace:

> Find five papers on protein structure prediction. Compare their methods, datasets, and reported results. Cite the original sources, save the comparison as a CSV file, and use Python to visualize results only where the reported metrics are comparable. Explain the limitations of the comparison.

With a configured model, paper search, and a Python environment, this task illustrates a typical Pi-Science workflow:

1. **Discover** — search literature and gather evidence.
2. **Compute** — organize findings and run an analysis.
3. **Inspect** — examine citations, generated files, and plots.
4. **Verify** — review execution records, code, and artifact provenance.
5. **Retain** — review useful findings before adopting them as research memory.

The agent's output and scientific conclusions still require human verification. For more involved investigations, see [Auto Research](docs/auto-research.md).

## Scientific ecosystem

Pi-Science includes **18 managed scientific MCP connectors exposing 85 tools**, with access to public resources such as PubMed, arXiv, Crossref, OpenAlex, RCSB PDB, AlphaFold DB, UniProtKB, Ensembl, and PubChem.

Explore research files directly in the browser without switching between separate viewers:

| Domain | Selected formats |
| --- | --- |
| Molecular structures | PDB, CIF, SDF, MOL2, XYZ, SMILES |
| Astronomy | FITS |
| Genomics | BED, GFF, GTF, VCF |
| Materials science | EIGENVAL, DOSCAR |
| 3D models | STL, OBJ, PLY, glTF, GLB |
| Data and documents | CSV, TSV, PDF, DOCX, XLSX, PPTX |

Custom MCP connectors, model providers, skills, and project instructions allow Pi-Science to adapt to different research domains. See [Web access and MCP](docs/web-access-mcp.md) and [Skill authoring](docs/skill-authoring.md).

## Architecture

```mermaid
flowchart LR
    UI[Browser workbench] -->|REST / SSE| CP[Node control plane]
    CP -->|IPC| W[Agent Core Workers]
    W --> H[AgentHarness / pi-ai]
    H --> S[(Durable sessions)]
    CP --> K[Python / R kernels]
    CP --> M[Memory service]
    M --> DB[(SQLite)]
```

AgentHarness manages agent execution and durable sessions. The Node control plane supervises isolated conversation Workers, coordinates scientific computation and memory, and serves the React workbench.

Learn more in the [architecture reference](docs/architecture.md).

## Privacy, safety, and data ownership

Pi-Science runs locally and works with ordinary project folders. It is not necessarily offline: model requests, built-in web access, scientific searches, and configured connectors may send data to external services. Optional AI session titles can also send conversation excerpts to the configured default model.

Workspace access, tool permissions, and execution isolation are governed by the runtime and platform configuration. Review these settings before working with sensitive research data. The default deployment is bound to loopback and is not intended for public or multi-user hosting.

See [Data ownership](docs/architecture.md#persistence-and-data-ownership), [Universal Sandbox](docs/universal-sandbox.md), and [Unified Memory](docs/unified-memory.md) for details and limitations.

## Documentation

| Guide | What you will find |
| --- | --- |
| [Deployment](docs/deployment.md) | Installation, diagnostics, updates, and recovery |
| [Model configuration](docs/model-config-native.md) | Providers, credentials, and local model endpoints |
| [Auto Research](docs/auto-research.md) | Research workflows and evaluation |
| [Unified Memory](docs/unified-memory.md) | Review, recall, retention, and migration |
| [Web access and MCP](docs/web-access-mcp.md) | Connectors, permissions, and web tools |
| [Skill authoring](docs/skill-authoring.md) | Custom research skills |
| [Architecture](docs/architecture.md) | Runtime, persistence, and process boundaries |

[Full documentation index →](docs/README.md)

## Development and contributing

Issues and pull requests are welcome. After installing dependencies, start the development environment with `pi-science start --dev`. Run the relevant tests and checks before submitting changes:

```bash
pnpm test
pnpm typecheck
pnpm lint
pnpm build
```

Changes to runtime behavior should include regression coverage. See [Development verification](docs/development-quality.md) for smoke tests, frontend UAT, and quality checks.

## License

Pi-Science is released under the MIT License.
