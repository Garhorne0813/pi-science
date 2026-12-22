# Sandbox behavior and platform acceptance

The default process sandbox uses Seatbelt on macOS and Bubblewrap with seccomp
on Linux. Workspace authorization applies to Bash, Python Notebook, background
analysis and user-configured local stdio MCP. The optional shared analysis
network preset is configured independently of filesystem grants.

| Area | Expected behavior | Acceptance coverage |
| --- | --- | --- |
| Directory grants | Bash reads an explicitly authorized read-only directory and writes to a read/write directory. An unselected workspace cannot access those directories. | Real Bash probes for readable content and allowed writes, including a second workspace. |
| Sensitive paths and links | Grants preserve credential and symlink restrictions. A link inside a writable grant does not grant access to its unapproved destination. | Real Bash attempts to read and overwrite protected and out-of-scope data. |
| Notebook | Python cells keep state across calls until their filesystem policy changes. The next cell receives a fresh kernel after a directory grant is removed. | Persistent Python state, environment protection and grant-revocation cases. |
| Running process revocation | An active process holding a user-managed grant stops when its grant revision changes. New processes use the latest policy. | A real Bash process reads shared data, loses its grant while running and cannot finish. A new command cannot read the data. |
| Local MCP | A user-configured connector can access authorized workspace data and receives only its own bound credentials. A builtin keeps its private scratch space. | Real stdio MCP proves the allowed operations and confirms that builtin connectors cannot use workspace directory grants. |
| Shared network preset | Public hostname decisions apply to analysis and local MCP. Explicit private endpoint exceptions remain role-local. Hard deny patterns take precedence. | Policy and approval tests cover allowed ports, shared approvals, revocation and denials. A real sandbox test uses a controlled TLS upstream and checks role isolation and a wildcard denial. |
| Other roles | Installation, control, BYOC and confined execution have independent authorization boundaries. | Installer write scope, policy role separation and sandbox process cleanup tests. |

The [platform acceptance suite](../apps/server/src/runtime/sandbox/platform-acceptance.test.ts)
runs using the [macOS and Linux CI matrix](../.github/workflows/sandbox-acceptance.yml).
For local execution, use a separate service data directory, the platform sandbox
dependencies and a supported Python environment.

```bash
export PI_SCIENCE_SANDBOX_TEST=1
export PI_SCIENCE_SANDBOX_PYTHON="$(python3 -c 'import os,sys; print(os.path.realpath(sys.executable))')"
export PI_SCIENCE_SANDBOX_PYTHON_ROOT="$(python3 -c 'import os,sys; print(os.path.realpath(sys.base_prefix))')"
export PI_SCIENCE_SANDBOX_RIPGREP="$(command -v rg)"
pnpm --filter @pi-science/server exec vitest run src/runtime/sandbox/platform-acceptance.test.ts
```

The local macOS arm64 run passed 25 cases. Two Linux-only cases and one
Homebrew Node case were skipped. Linux runtime results are tracked separately.
See [sandbox profiles](sandbox-profiles.md) for operator and user configuration.
