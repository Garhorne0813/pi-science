# Pi-Science 技能作者指南

内置技能位于仓库 `skills/<name>/`，Runtime 直接读取安装包中的完整技能目录（含脚本、引用与资产）。本指南定义作者契约；CI 通过 `pnpm test:skills`（`skills/skill-contract.test.ts` + 各技能 `tests/`）强制校验。

## 目录结构

```
skills/<name>/
├── SKILL.md            # 必填：frontmatter + 正文（触发条件、工作流、检查点）
├── tests/              # 推荐：vitest（skill-content.test.ts）+ fixtures.json
├── reference/          # 可选：大引用文件（每个 ≤ 512KB，更大请拆分）
├── *.py / *.js / *.sh  # 可选：helper 脚本（frontmatter requirements 声明依赖）
└── requirements.txt / pyproject.toml   # 可选：依赖清单
```

## Frontmatter 必填字段

```yaml
---
name: my-skill            # 小写连字符，必须与目录名一致（强制）
description: "一句话触发条件 + 作用。首行 ≤ ~200 字符，全文 ≤ 1024 字符"
version: 0.1.0
license: Apache-2.0       # 必须显式声明（内置技能缺失 = 校验失败）
---
```

- **license 必填**：缺失时默认回退为 `UNLICENSED`（不再静默假定 Apache-2.0）并产生校验警告；内置技能缺失直接校验失败。第三方依赖逐项在 `third_party` 声明其 license。
- **description 渐进披露**：description 是模型发现技能时唯一可见的摘要，第一句应是精准触发条件；细节放正文按需披露，避免全文塞进 description 造成每次会话的 token 膨胀。

## 可选字段

| 字段 | 类型 | 说明 |
|---|---|---|
| `category` | string | 默认 `general`，如 `research`/`visualization`/`chemistry` |
| `risk` | `low`/`medium`/`high` | 高风险的技能应声明 `required_tools` 或 `required_mcp_tools` |
| `requirements` | array | 每项 `{ name, kind: command/python/node/r/package/gpu/service, version?, optional?, description? }`；只读类技能用 `optional: true` 保持零配置可用 |
| `third_party` | array | 每项 `{ kind, name, provider?, license?, terms_url?, info_url?, privacy_url? }`，**license 必填** |
| `entrypoints` | array | 入口文件相对路径；必须真实存在于技能目录（强制） |
| `required_tools` / `required_mcp_tools` | array | 运行时必需的工具/MCP 工具名 |
| `compatibility` | string | 互操作提示（如 `claude`、`pi`、`*`），仅作信息元数据 |
| `metadata` | object | 扩展元数据（透传保留） |

## 不支持的 Claude Code 专属字段

以下 Agent Skills 字段会被解析但**不生效**，并在校验中产生警告：`allowed-tools`、`disable-model-invocation`、`model`。不要依赖它们约束 pi-science 运行时的行为。

## 校验规则（`pnpm test:skills` 强制）

- frontmatter 必须是合法 YAML 且通过 `skillMetadataSchema`
- 内置技能必须显式声明 license；目录名 === 技能名
- `entrypoints` 声明的文件必须存在
- 大文件（> 512KB）与过长 description（> 1024 字符）产生警告
- 每个技能自己的 `tests/*.test.ts` 会被同一命令发现并执行（无需登记）

## 运行时行为

- **内置（Built-in）** 随安装包分发，在所有工作区可用。Settings 支持查看与按名称启停。Agent 从技能所在目录解析脚本、引用与资产，沿用沙箱的技能资源只读授权。
- **用户（User）** 安装到 `~/.pi/agent/skills/<name>/`，跨工作区共享。`~/.agents/skills/` 用于兼容发现，在 Settings 中可查看。显式配置的技能目录仍参与发现，优先级低于这两个用户目录。
- **项目（Project）** 安装到 `<workspace>/.pi/skills/<name>/`。从 GitHub 导入、上传或手工创建时可选择安装范围。用户级安装无需工作区，项目级安装需要有效的工作区。同一范围里已有同名安装时，Settings 会拒绝覆盖。
- Settings 保留安装实例。工作区中按 Project → User → Built-in 选出同名技能的有效实例，Agent、技能子 Agent 和 slash commands 使用同一套发现规则。全局 Settings 显示共享默认选择和各个项目的安装。启停策略按技能名称应用到所有工作区中的同名实例。若部分活跃会话暂时无法同步，Settings 会保留已保存的策略并显示重试入口。
- 旧版项目里的官方副本缺少来源标记。与随包发布版本完整一致的目录会从项目发现中排除，磁盘文件原样保留。有内容差异、额外文件或其他来源不明的目录仍作为项目技能显示，Settings 会提示与内置技能同名，并显示两者的版本和生效状态。遇到来源不明的旧副本，先查看两个版本并备份项目目录，将确认过时的副本移出 `.pi/skills/` 后刷新技能，核对新版内置技能是否生效。项目自定义内容可保留作为覆盖。工作区初始化不再写入项目技能目录。若用户主动在项目范围内安装同名技能，确认过的旧镜像会先归档到 `.pi/skills/.legacy-*/`，再发布新安装。
- 对话中可以起草或审阅技能，安装由用户在 Settings 中选择范围并确认。对话产生的草稿文件遵循当前会话的工作区写入权限。
