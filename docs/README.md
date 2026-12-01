# Documentation

## Current behavior

- [Architecture](architecture.md) / [中文](architecture.zh-CN.md)
- [Deployment](deployment.md) / [中文](deployment.zh-CN.md)
- [AI model connections](implementation/ai-models-connections.md) and [native configuration](model-config-native.md)
- [Universal sandbox](universal-sandbox.md) and [profiles](sandbox-profiles.md)
- [Skill authoring](skill-authoring.md)
- [Auto Research](auto-research.md) and [task execution](task-execution.md)
- [Unified Memory](unified-memory.md)
- [Web access and MCP](web-access-mcp.md)

## Maintainer references

- [Server service ownership and protocols](server-service-boundaries.md)
- [Frontend runtime ownership and recovery](frontend-agent-runtime.md)
- [Development verification](development-quality.md)
- [Dependency patch maintenance](../patches/README.md)
- [Server code conventions](server-code-conventions.md)
- [UI style reference](ui/deepseek-harness-reference.md)
- [Session persistence](agent-core-session-conversion.md)
- [Performance baselines](performance/)
- [RFCs](rfcs/) — proposals for architectural decisions

## Implementation and history

- [Implementation documents](implementation/README.md) cover feature internals, design decisions, reviews and validation.
- [Archive](archive/README.md) holds historical PRDs, handoffs and integration notes.

Keep supported behavior and operational guides in the main directory. Use
`implementation/` for feature internals and development records, and
`archive/` for superseded proposals and handoffs.
