# Role-based process sandbox

The execution layer uses server-selected role
policies feed a common process launcher, OS restrictions constrain filesystem
and network access, and host-owned proxies enforce outbound allowlists. It uses
the existing pinned `@anthropic-ai/sandbox-runtime@0.0.79` backends: Seatbelt on
macOS and Bubblewrap plus seccomp on Linux. Missing isolation refuses execution.

## Execution boundaries

| Profile | Callers and filesystem scope | Host grants | Default network |
| --- | --- | --- | --- |
| `analysis` | Bash, Python Notebook, background Jobs; workspace data writable, runtime dependencies read only | Explicit read/write directories | Versioned science API allowlist over HTTPS |
| `mcp` | Local stdio MCP servers, including discovery/probes; user connectors have workspace access; builtins read installed code/dependencies and write private scratch only | Explicit read/write directories for user connectors only | Versioned science API allowlist over HTTPS |
| `install` | Environment service creating one new revision; only that prefix and package cache writable | None | Conda-forge, Anaconda, PyPI and Python file hosting over HTTPS |
| `control` | Environment health-check helpers; installed prefix read only, private scratch writable | None | None |
| `byoc` | Provider-helper factory; frame workspace and stage writable, SDK read only | None | Only the registered HTTPS endpoint, intersected with the operator BYOC allowlist |
| `candidate` | Budget-bound candidate `input` readable and `work` writable | None | Always none |

Profiles are internal policy values. Tool arguments, workspace settings, request
environment variables and HTTP surface labels cannot choose a role or grant
runtime dependencies. Candidate policy cannot be widened to another profile.
Builtin MCP connectors retain the MCP network profile and live network grants,
but do not inherit workspace, session full-access, operator filesystem grants or
analysis runtime paths. Their working directory is the read-only MCP installation.
Credential glob scans cover only their private scratch directory, so startup does
not traverse the research workspace or nested worktrees. Web Access receives only
its own configuration through the launcher and stores its cache in private scratch.
`providerHelperPolicy` binds each helper to one server-registered public HTTPS
endpoint; missing endpoints have no network and unapproved endpoints fail.
Provider registration UIs, remote schedulers and new remote-service adapters are
not added by this change; adapters can use this factory for their local helpers.

```mermaid
flowchart LR
  A[Bash / Notebook / Job / local MCP / installer] --> B[Server policy and role]
  B --> C[Private manifest and independent watchdog]
  C --> D[Seatbelt or Bubblewrap + seccomp]
  D --> E[Authorized data and read-only runtime]
  D --> F[Role HTTP / SOCKS proxy]
  F --> G[Allowed public destinations]
```

## Operator configuration

Set `PI_SCIENCE_SANDBOX_PROFILES` on the server to a canonical absolute path to
a private, operator-owned, single-link JSON file (mode 0600). Keep it outside
all writable workspaces and host grants. Workers receive this path only through
trusted launch configuration. No configuration file is required for the built-in
science allowlist or the default environment-install repositories. Science
allowlist version 1 includes exact NCBI E-utilities and PubChem, UniProt REST,
EBI, RCSB file, Ensembl REST, and Crossref API hostnames for `analysis` and
local `mcp`. Settings → Network shows the built-in list and its version.
Operator and user deny rules take precedence over defaults.

Example (replace directory examples with existing canonical directories):

```json
{
  "schemaVersion": 1,
  "userReadPaths": ["/srv/research/reference-data"],
  "userWritePaths": ["/srv/research/approved-results"],
  "profiles": {
    "analysis": {
      "allowedDomains": ["eutils.ncbi.nlm.nih.gov", "rest.uniprot.org"],
      "deniedDomains": []
    },
    "mcp": {
      "allowedDomains": ["eutils.ncbi.nlm.nih.gov", "api.crossref.org", "www.ebi.ac.uk"]
    },
    "install": {
      "allowedDomains": ["conda.anaconda.org", "pypi.org", "files.pythonhosted.org"]
    }
  }
}
```

### Shared analysis network preset

Set `"networkPreset": "shared-analysis"` in the operator JSON selected by
`PI_SCIENCE_SANDBOX_PROFILES`. The preset uses the same default public destinations and
hard deny patterns for Bash, Notebook,
background analysis and local MCP. For example, a minimal configuration is
`{"schemaVersion":1,"networkPreset":"shared-analysis"}`. Existing profile
configuration outside the preset continues to use pi-science defaults.

Public hostname permissions apply across analysis and local MCP, including
existing hostname decisions from either role. Role-specific URL and private
endpoint allows remain local to their original role. Public URL denials and
operator denials from either participating role veto the corresponding
connections. Public hostname permissions cover HTTP ports 80, 443, 8080 and
8443 and CONNECT or SOCKS TLS tunnels on 443 and 8443. pi-science still checks
TLS ClientHello authority and the resolved destination. Explicit role-specific
operator and Settings rules retain their existing transport and address controls.

The workspace agent can proactively call `request_network_access` for a concrete
public hostname. Under the preset, the approval states that it applies to
analysis and local MCP across projects. Private addresses require an explicit
role-specific rule and are ineligible for this hostname approval. Installation,
control, BYOC and candidate/confined network policy stay separate. The preset
also retains its network limits when a session selects Auto or Full access.

After selecting the preset, restart existing analysis kernels and reconnect local
MCP to apply the new base policy. Subsequent grant changes flow through the live
decision ledger and close affected connections. See the
[behavior matrix](sandbox-behavior-matrix.md) for the source version and platform
verification status.

### Workspace-specific directory grants

Use `workspaceGrants` to bind input and output directories to a single workspace.
Keys are the exact canonical workspace roots. A workspace receives only its own
entry, including when another workspace lives under the same parent. Global
`userReadPaths` and `userWritePaths` still apply independently.

```json
{
  "schemaVersion": 1,
  "workspaceGrants": {
    "/srv/research/workspace-a": {
      "readPaths": ["/srv/datasets/reference-a"],
      "writePaths": ["/srv/results/project-a"]
    }
  }
}
```

Bash, Python Notebook, background analysis jobs and user-configured local stdio
MCP use the selected workspace's grants. Write roots also permit reads.
Use existing canonical, narrow directories outside the service configuration
and protected trees. Builtin MCP, candidate and confined workloads, installers,
control helpers and BYOC helpers keep their own filesystem boundaries.

An external output directory is available to the subprocess. Artifact discovery
continues to operate on workspace files. A filesystem configuration change
affects new admissions and makes the next Python cell recreate its kernel.
Stop or reconnect already running subprocesses when revoking their access.

A missing port means HTTPS port 443. An explicit port permits that destination
port; `*.example.org` matches subdomains only. Exact RFC1918 IPv4 addresses
with optional ports are accepted. Bare `*`, other IP literals, localhost, local
names, unknown fields and unsupported role keys are rejected. Specifying
`install.allowedDomains: []` disables package network access. Deny rules take
precedence, including the built-in blocks on common exfiltration destinations.
Sensitive files and persistence paths remain denied within host grants.

Profile contents contribute to the policy digest. Changed configuration changes
kernel identity; a stale admission fails before process startup. Existing
running processes keep their original OS policy and proxy until stopped. Stop
active workloads before revoking grants. The existing shared
`PI_SCIENCE_SANDBOX_READ_POLICY` independently bounds dependency reads and protects
service-owned data.

## User-approved network access

Settings → Network manages persistent domain decisions for `analysis` and local
`mcp`. The default profile keeps their decisions independent. The Shared analysis
preset shares public hostname decisions. Decisions apply to every workspace
served by this user’s server. Entering a full HTTP(S) URL authorizes its scheme, hostname and port
across all paths. HTTP defaults to port 80 and HTTPS to port 443. For example,
`https://api.company.internal/v1` is stored as `https://api.company.internal:443`
and `http://nas.company.local:9000/api` as `http://nas.company.local:9000`.
Use a dotted DNS hostname or an RFC1918 IPv4 address. Expand short names such
as `nas` with their DNS search suffix before adding the URL.
Under the default profile, a bare public hostname grants a ClientHello-inspected
TCP tunnel on port 443.
A bare RFC1918 IPv4 address allows HTTP and a tunnel on its specified port
(default 443). A URL block applies to its scheme, host and port. Bare hostname
blocks apply on all ports and operator port-specific blocks apply to both
protocols on their specified port. Blocks override configured allows.
Removing a decision restores the other applicable rules. Operator and built-in
deny rules always win. Candidate, install, control and BYOC processes do not
inherit these decisions.

When a workspace Bash/kernel or local MCP process reaches an unapproved
proxy destination, the trusted launcher sends an authenticated request to the
owning session's approval channel. The browser permission card offers **Always allow**, **Deny this request**, and
**Never allow**. The launch profile selects `analysis` or `mcp`; the model does not choose it. Confined/Candidate workers cannot request network approvals. Workspace-scope
delegated workers have separate protected channels that forward requests to their
authenticated Parent session, including nested delegation. Parent approval does
not inherit its filesystem grants or session approval mode into the child.
Closing the Parent, stopping the child or aborting an MCP request cancels pending
authorizations. With the default profile, proxy-triggered permission cards accept
bare public hostnames and exact RFC1918 IPv4 endpoints. The Shared analysis preset
prompts only for public hostnames. Add a full URL in Settings to grant access to an internal
hostname or to select a specific scheme.

MCP discovery begins before the first model generation of an admitted operation,
after the session is registered and can receive browser responses. Admission and
abort remain responsive during discovery. Pending MCP tool selections remain in
the durable lane configuration across opens without prompts; the executable
registry contains only discovered, permitted tools. Discovery reconciles those
selections before model generation. Only newly created sessions opt into initial
MCP defaults; missing runtime settings on an imported session do not imply opt-in.
Each local MCP connection carries a
private context ID: discovery and RPC active-time limits pause only while that
connection waits for network approval. The 120-second authorization wait and the
host task deadline still apply; unrelated connectors do not receive extra time.

The top-level interactive agent can use `request_network_access` to ask for a
public hostname before attempting a connection. Proxy-triggered approval holds
the original request and reloads policy before continuing that connection. No Bash command or MCP operation is replayed. Denials, closed
connections, missing session channels and unreadable policy fail closed. The
channel token lives only in service-owned state and the private launcher manifest,
never in workload arguments or environment. Remote MCP services' own internal
network traffic is outside the local proxy's visibility. Approval scope remains
persistent across projects, explicitly stated on the card; temporary grants are
not introduced by this change.

Decisions are atomically persisted to the service-owned `network-permissions/grants.json`
in `PI_SCIENCE_HOME`, with cross-process locking and revision fencing. A settings
change while a prompt is pending invalidates that approval. This file and its
parent directory must remain outside writable sandbox grants; file tools cannot
modify it. Corrupt/unreadable state closes access. A running proxy also refuses
a removed or rolled-back ledger instead of silently restoring broader access.

Each eligible launcher reads these decisions before new proxy connections and
checks open connections every 200 ms. Revocations close affected HTTP and SOCKS
connections, while the kernel and its Python variables remain alive. The dynamic
decisions do not change kernel identity. Proxies launched before this feature
must be restarted once to gain this update support. Operator configuration
changes still follow the restart rules above.

The authenticated settings API exposes `GET /api/settings/network`,
`POST /api/settings/network` with `{ profile, domain, decision: "allow" | "deny" }`,
and `DELETE /api/settings/network` with `{ profile, domain }`. The GET response
includes the read-only operator baseline as well as saved user decisions. The
`domain` field accepts a URL on writes. The response includes the normalized
URL rule with an explicit port and no path.

## Network and credentials

Every launch owns HTTP and SOCKS proxies with its role policy and, for analysis
and local MCP, the current user-approved network decisions. Linux
uses SRT's Unix-socket/socat bridge into a fresh network namespace; macOS permits
only the assigned proxy ports. Raw outbound, arbitrary loopback access and
arbitrary Unix sockets remain blocked. Proxies pin connections to DNS answers
checked by SRT's resolved-address guard; host proxy environment is not inherited.

HTTP requests use validated absolute authorities. CONNECT and SOCKS tunnels
require a bounded TLS ClientHello. Hostname destinations require matching SNI;
explicitly approved IPv4 destinations can omit SNI. Malformed and encrypted
ClientHello names are refused. SOCKS supports domain-name and IPv4 CONNECT with
no authentication. These are destination-bounded raw TCP tunnels after initial
ClientHello inspection: the proxy neither terminates TLS nor verifies a successful
TLS handshake, and subsequent bytes may be non-TLS. A client must present the
accepted ClientHello prefix before upstream connection; bare plaintext connections
and UDP remain blocked. Normal HTTPS clients validate certificates themselves.
Clients must use the provided proxy variables; applications that bypass them
receive OS denials. Node's environment proxy support is enabled, and the system
CA bundle in private scratch combines Node's bundled Mozilla roots, platform
trust-store roots and the existing OS certificate file for curl, Python and Node.
This avoids relying solely on macOS's potentially older `/etc/ssl/cert.pem`;
normal certificate and hostname verification remain enabled. An operator can
extend trust for Sandbox workloads by setting PI_SCIENCE_SANDBOX_CA_FILE to a
PEM certificate bundle of at most 2 MiB. The Sandbox validates and re-encodes
those certificates before including them in its bundle. Process-level CA
overrides such as NODE_EXTRA_CA_CERTS are independent of Sandbox trust.

Credential filename discovery runs at launch and has a time and entry budget.
Stable protected directories are enforced by the OS policy for the lifetime of
the process. Keep credentials in those directories or outside granted read
roots. A filename scan only covers the paths observed at launch. The 30-second
scan deadline is checked between filesystem operations. On a blocked network
mount, an outstanding directory read or stat may return after that deadline.
Cancellation stops further traversal, and preparation fails before a workload
can use an incomplete policy.

General workloads receive a rebuilt environment without model keys or internal
tokens. MCP receives only its own explicit credential bindings. Web Access gets
a bounded snapshot of its own config in private scratch, without access to the
host service state directory. TLS certificate files are public trust material;
connector credentials remain private per-launch data and are cleaned up with
that launch.

## Lifecycle and native file tools

Linux retains PID namespaces, parent-death behavior and the independent Node
watchdog. macOS additionally compiles a small trusted native supervisor into the
private control directory; `/usr/bin/clang` and `/usr/bin/sandbox-exec` are
required. It lives in a separate session, watches owner death and wall time, and
identifies detached descendants through a unique harmless Mach permission in
their inherited sandbox. It checks process start identities before signaling.
The Darwin sandbox query SPI is a platform dependency, not a public stable API.
This remains a same-user application sandbox, not hostile multi-tenant or VM
isolation; resource quotas and kernel exploit resistance are outside its scope.

Darwin native reads use `O_NOFOLLOW_ANY` and stable single-link descriptors.
Native write/edit commits use a confined helper, because Node cannot do Linux's
`/proc/self/fd` directory traversal on macOS. An idle kernel replacing a parent
path therefore cannot redirect a host-side write outside the workspace.
Ordinary writes are capped at 16 MiB. Artifact capture uses the same bounded
descriptor reads. External host-grant writes are not automatically published as
workspace artifacts.

`trusted-host` remains an explicit administrator-selected compatibility backend;
no error or missing dependency switches execution to it. Candidate execution
always requires isolation. Sandboxed R Notebook execution remains disabled
pending its own bridge acceptance. HTTP/SSE MCP endpoints retain their existing
host-side authorization and outbound policy; they are not local subprocesses.

## Verification

Normal tests cover role separation, configuration validation, stale admission,
domain/port boundaries, malformed and fragmented TLS ClientHello, SNI refusal,
native descriptor reads and existing lifecycle behavior. Protocol-only legacy
fixtures explicitly select `trusted-host`; they are not isolation evidence.

Run real acceptance on each supported OS:

```bash
PI_SCIENCE_SANDBOX_TEST=1 \
PI_SCIENCE_SANDBOX_PYTHON_ROOT=/absolute/trusted/python-prefix \
pnpm --filter @pi-science/server exec vitest run \
  src/runtime/sandbox/platform-acceptance.test.ts
```

Linux additionally needs Bubblewrap, socat, ripgrep and user/PID namespace support.
The suite accesses `https://example.com` for allowlisted HTTPS acceptance and
checks that `example.org` is denied. It exercises Bash, Python state, detached
descendants, deadline enforcement, installation writes, real MCP and Jobs.
The sandbox acceptance workflow runs both macOS and Linux. A skipped suite is
not platform acceptance.

CI pins every Linux runner in the quality and sandbox-acceptance workflows to
the Ubuntu 24.04 runner image because `ubuntu-latest` moved to Ubuntu 26.04,
whose AppArmor policy denies the capability the sandbox needs inside its
nested user namespace, so apply-seccomp fails on `/proc/self/setgroups` and
every sandboxed call is refused. The pin is a CI compatibility fix, not
support for 26.04. Hosts that cannot satisfy the sandbox still fail closed.


## Writable operator-config ancestors

`Operator sandbox config has a writable ancestor` means a directory containing
operator configuration allows group or other users to write (for example, mode
`775` or `777` without the sticky bit). A private `600` config file or `700`
immediate parent is insufficient when a higher directory can be replaced.
The error includes the offending directory and its mode.

New application state roots are created with mode `700`, including when the
launcher runs under `umask 002`. Existing directories retain their permissions.
For an existing installation, remove group/other write permission from the
reported directory if you own and administer it (`chmod go-w /reported/path`),
or move `PI_SCIENCE_HOME` (or the explicit operator config) under a trusted
ancestor chain. This check applies to session approval state, network grants,
and sandbox profile configuration; it remains enforced in every approval mode.


## Linux install/start preflight

The POSIX installer checks `rg`, `socat` and `bwrap` before invoking pnpm, and
startup repeats the check before launching services. `pi-science doctor` runs the
same discovery and namespace probe. The probe is offline, has a 10-second timeout,
and runs `/bin/true` with a read-only root in new user, mount, PID and network
namespaces. It verifies Bubblewrap startup; it does not replace the full runtime
acceptance suite above.

Helpers are discovered on the install/start shell's absolute PATH entries and
canonicalized. Explicit `PI_SCIENCE_SANDBOX_RIPGREP`, `PI_SCIENCE_SANDBOX_SOCAT` and
`PI_SCIENCE_SANDBOX_BWRAP` absolute paths take precedence; invalid overrides fail
instead of falling back. The resolved paths are exported to the server and its
workers, so helper discovery still works when the launcher rebuilds PATH.

Missing packages produce installation commands for Debian/Ubuntu, Fedora and
Arch. A namespace failure reports Bubblewrap's error and directs the operator to
host/container namespace and AppArmor policies; no automatic isolation downgrade
is performed. Explicit administrator-selected `PI_SCIENCE_EXECUTION_MODE=trusted-host`
retains its existing compatibility behavior and prints that the preflight is
skipped. macOS is unaffected by this Linux-only check.


## Linux runtime diagnostics and user-installed commands

A session reports bounded, redacted MCP discovery failures in its state. The
conversation shows a collapsible notice when some connectors failed; working
connectors remain available. Authentication values and URL credentials/query
strings are removed before diagnostics reach the browser.

MCP command discovery uses the service operator's PATH, captured separately from
workspace environment overrides. Writable workspace executables and relative PATH
entries are excluded. Node package launchers such as npm/npx use the trusted Node
executable directly and receive a narrow package read grant; uvx symlinks retain
`uv tool run` behavior. Executable dependencies are protected from writes even in
full-access sessions. Command discovery does not grant network access or authorize
package downloads.

Micromamba downloads honor `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` without
requiring a Node startup flag, while preserving normal TLS certificate validation.
Linux launcher status and doctor distinguish exited zombie processes from live
processes, retain process identity checks, and tolerate a process disappearing
while `/proc` is read.

### Private IPv4 services

Settings → Network and network permission cards accept exact RFC1918 IPv4
addresses (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`) with an optional
port, for example `192.168.1.10:8080`. These entries allow HTTP and a
destination-bounded TCP tunnel after TLS ClientHello inspection on that port;
omitting the port means 443. Operator profile
`allowedDomains` and `deniedDomains` accept the same endpoint syntax. Public
hostname approvals remain restricted to ClientHello-inspected tunnels on port 443. IP ranges, loopback, link-local,
metadata addresses and noncanonical IP spellings are not accepted as user grants.

An IP allowance is scoped to analysis or MCP, persists across projects, and
can be revoked while kernels remain running. Denials take precedence. Broad
public HTTPS access does not grant private IP access. A bare hostname allowance
still requires an independent IP allowance to reach an RFC1918 address. A Settings URL allowance permits RFC1918 IPv4 DNS answers for
that exact scheme, hostname and port, without creating an IP rule. New connections
resolve the hostname and use the checked addresses, so changes in DNS take effect
without editing the rule. URL rules retain explicit denies and protections for
loopback, link-local, cloud metadata and the proxy host’s own addresses.
The ClientHello prefix for an IP literal may omit SNI; hostname tunnels require
matching SNI. After that check the proxy forwards raw TCP bytes without verifying
a TLS handshake. These permissions therefore authorize TCP access to the exact
approved endpoint, not an HTTPS-only protocol boundary. UDP remains blocked.
Settings help and the approval card disclose this scope before access is granted.

### User-managed folder access

Open **Settings → Folder access** from a workspace to add an absolute directory
on the pi-science server. Choose read-only or read/write, and edit or remove a
grant from the same tab. Administrator entries are displayed separately and
remain effective until the administrator updates the configuration. Another
covering permission can still authorize a path after an individual grant is
removed.

The interactive workspace agent can list grants via `list_host_grants` and
request a specific folder via `request_host_access`. The user's chosen access
level is stored for that workspace. An intervening settings change invalidates
a pending approval.

User-managed grants are bound to the workspace and the approved directory
identities. Active sandboxes that received user-managed grants monitor their
revision. A change triggers process retirement through the existing watchdog,
so running Bash commands, kernels, jobs and local user MCP processes can
stop. The next agent turn reconnects local MCP after the grant revision changes.
A later Bash or Notebook execution receives the current policy. The page
accepts paths on the server, including when the browser runs on another host.
