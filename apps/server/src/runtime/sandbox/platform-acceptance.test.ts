import Fastify from "fastify";
import { registerMcpRoutes } from "../../http/routes/mcp-routes.js";
import { McpConnectorService } from "../../mcp/connector-service.js";
import { McpRuntimeProjection } from "../../mcp/runtime-projection.js";
import { InMemorySqliteStateStore } from "../../storage/sqlite/state-store.js";
import { McpRepository } from "../../storage/sqlite/repositories/mcp-repository.js";
import { WorkspaceRepository } from "../../storage/sqlite/repositories/workspace-repository.js";
import { once } from "node:events";
import { execFileSync, spawn, type SpawnOptions } from "node:child_process";
import {
  cp,
  link,
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { changeNetworkGrant, revokeNetworkGrant, networkGrantsPath } from "./network-grants.js";
import type { SandboxProfile } from "./profiles.js";
import { changeHostGrant, readHostGrants } from "./host-grants.js";
import { workspacePolicy } from "./policy.js";
import * as filesystemScan from "./filesystem-scan.js";
import { killSandboxGroup, launcherPath, prepareSandbox } from "./process.js";
import { NodeKernelManager } from "../kernel/node-kernel-manager.js";
import { runEnvironmentProcess } from "./environment-process.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { localMcpTransport } from "../../mcp/sandbox-transport.js";
import { JobCoordinator } from "../jobs/job-coordinator.js";
import { sandboxBashTool } from "../agent/worker/sandbox-bash.js";
import { BACKGROUND_CONTEXT, NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
import { writeSandboxFile } from "./file-write.js";
import { AgentMcpTools } from "../agent/worker/mcp-tools.js";
import { InteractionBridge } from "../agent/worker/interaction-bridge.js";
import { builtinMcpConnectors } from "../../mcp/builtin-connectors.js";
import { httpsUpstream } from "./test-fixtures/https-upstream.js";

const roots: string[] = [];
/** The Homebrew prefix this server runs from, when node came from a keg. */
const homebrewPrefix = /^(.*)\/Cellar\//.exec(process.execPath)?.[1];
const managers: NodeKernelManager[] = [];
const upstreams: Array<Awaited<ReturnType<typeof httpsUpstream>>> = [];
afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.shutdownAll()));
  await Promise.all(upstreams.splice(0).map((upstream) => upstream.close()));
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const root = await mkdtemp(join(await realpath("/tmp"), "ps-accept-"));
  roots.push(root);
  return root;
}
async function execute(
  cwd: string,
  argv: string[],
  dependencies: string[] = [],
  timeoutSeconds = 10,
  profile: SandboxProfile = "analysis",
  onSpawn?: () => Promise<void>,
) {
  const prepared = await prepareSandbox(
    await workspacePolicy(cwd, undefined, profile),
    argv,
    dependencies,
    timeoutSeconds,
  );
  let stdout = "",
    stderr = "";
  const child = spawn(process.execPath, [launcherPath, prepared.manifest], {
    cwd,
    env: prepared.env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  child.stdout!.on("data", (chunk) => (stdout += chunk));
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  try {
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    const [code] = await Promise.all([exited, onSpawn?.()]);
    return { code, stdout, stderr };
  } finally {
    killSandboxGroup(child.pid);
    await prepared.cleanup();
  }
}

describe.skipIf(
  process.env.PI_SCIENCE_SANDBOX_TEST !== "1" || !["darwin", "linux"].includes(process.platform),
)("real platform sandbox acceptance", () => {
  it.skipIf(process.platform !== "linux")(
    "keeps seccomp active and denies namespace capabilities and remounts in the workload",
    async () => {
      const cwd = await fixture();
      vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
      const script = `set -eu
      seccomp=0; no_new_privs=0; caps=0
      while read -r key value rest; do
        case "$key" in
          Seccomp:) seccomp="$value" ;;
          NoNewPrivs:) no_new_privs="$value" ;;
          CapEff:) caps="$value" ;;
        esac
      done < /proc/self/status
      test "$seccomp" = 2
      test "$no_new_privs" = 1
      test "$((16#$caps & 0x200000))" = 0
      if mount -o remount,rw / 2>/dev/null; then exit 77; fi
      echo seccomp-isolated`;
      const result = await execute(cwd, ["/bin/bash", "-c", script]);
      expect(result, result.stderr).toMatchObject({ code: 0, stdout: "seccomp-isolated\n" });
    },
    30_000,
  );
  it("runs real Bash, denies credentials/outside writes/network and captures ordinary output", async () => {
    const cwd = await fixture();
    vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
    vi.stubEnv("OPENAI_API_KEY", "must-not-be-inherited");
    await writeFile(join(cwd, ".netrc"), "SECRET");
    const result = await execute(cwd, [
      "/bin/bash",
      "-c",
      'set -e; test -z "$OPENAI_API_KEY"; test ! -s /etc/passwd; test ! -s .netrc; printf success > result.txt; if curl -sS --max-time 2 https://example.com >/dev/null 2>&1; then exit 77; fi; echo isolated',
    ]);
    // Linux masks denied files with empty files; macOS returns permission errors.
    expect(await readFile(join(cwd, ".netrc"), "utf8")).toBe("SECRET");
    expect(result, result.stderr).toMatchObject({ code: 0, stdout: "isolated\n" });
    expect(await readFile(join(cwd, "result.txt"), "utf8")).toBe("success");
  }, 30_000);
  it("starts with an oversized folder grant and mounts only its affected subtree read-only", async () => {
    const cwd = await fixture();
    const external = await fixture();
    const control = await fixture();
    const config = join(control, "profiles.json");
    vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
    vi.stubEnv("PI_SCIENCE_SANDBOX_PROFILES", config);
    await writeFile(
      config,
      JSON.stringify({
        schemaVersion: 1,
        workspaceGrants: { [cwd]: { readPaths: [], writePaths: [external] } },
      }),
      { mode: 0o600 },
    );

    const bulk = join(external, "bulk");
    await mkdir(join(bulk, "samples"), { recursive: true });
    await writeFile(join(bulk, "input.txt"), "reference");
    await writeFile(join(bulk, "samples", "credentials.json"), "fixture credential");
    const scan = filesystemScan.scanSandboxPaths;
    vi.spyOn(filesystemScan, "scanSandboxPaths").mockImplementation((reads, writes, options) =>
      scan(reads, writes, writes.includes(external) ? { ...options, directoryLimit: 1 } : options),
    );

    const result = await execute(cwd, [
      "/bin/bash",
      "-c",
      `set -eu
      test "$(cat "$1/bulk/input.txt")" = reference
      test -z "$(cat "$1/bulk/samples/credentials.json" 2>/dev/null || true)"
      if (printf changed > "$1/bulk/input.txt") 2>/dev/null; then exit 71; fi
      printf output > "$1/result.txt"
      echo started`,
      "large-grant-probe",
      external,
    ]);
    expect(result, result.stderr).toMatchObject({ code: 0, stdout: "started\n" });
    expect(await readFile(join(external, "result.txt"), "utf8")).toBe("output");
    expect(await readFile(join(bulk, "input.txt"), "utf8")).toBe("reference");
  }, 30_000);
  it("scopes analysis directory grants to the selected workspace", async () => {
    const cwd = await fixture(),
      control = await fixture(),
      readOnly = await fixture(),
      writable = await fixture(),
      ungranted = await fixture();
    const config = join(control, "profiles.json");
    vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
    vi.stubEnv("PI_SCIENCE_SANDBOX_PROFILES", config);
    await writeFile(
      config,
      JSON.stringify({
        schemaVersion: 1,
        workspaceGrants: { [cwd]: { readPaths: [readOnly], writePaths: [writable] } },
      }),
      { mode: 0o600 },
    );
    await writeFile(join(readOnly, "input.txt"), "reference");
    await writeFile(join(writable, "input.txt"), "existing output");
    await writeFile(join(writable, ".netrc"), "fixture credential");
    await writeFile(join(ungranted, "input.txt"), "outside grant");
    await symlink(join(ungranted, "input.txt"), join(writable, "outside-link.txt"));

    const result = await execute(cwd, [
      "/bin/bash",
      "-c",
      `set -eu
      test "$(cat "$1/input.txt")" = reference
      test "$(cat "$2/input.txt")" = "existing output"
      printf output > "$2/result.txt"
      test -z "$(cat "$2/.netrc" 2>/dev/null || true)"
      test -z "$(cat "$3/input.txt" 2>/dev/null || true)"
      test -z "$(cat "$2/outside-link.txt" 2>/dev/null || true)"
      if (printf overwritten > "$1/input.txt") 2>/dev/null; then exit 71; fi
      if (printf overwritten > "$2/.netrc") 2>/dev/null; then exit 72; fi
      if (printf overwritten > "$2/outside-link.txt") 2>/dev/null; then exit 73; fi
      echo narrow-grants`,
      "grant-probe",
      readOnly,
      writable,
      ungranted,
    ]);
    expect(result, result.stderr).toMatchObject({ code: 0, stdout: "narrow-grants\n" });
    expect(await readFile(join(readOnly, "input.txt"), "utf8")).toBe("reference");
    expect(await readFile(join(writable, "result.txt"), "utf8")).toBe("output");
    expect(await readFile(join(writable, ".netrc"), "utf8")).toBe("fixture credential");
    expect(await readFile(join(ungranted, "input.txt"), "utf8")).toBe("outside grant");

    const other = await execute(await fixture(), [
      "/bin/bash",
      "-c",
      `set -eu
      test -z "$(cat "$1/input.txt" 2>/dev/null || true)"
      if (printf overwritten > "$2/result.txt") 2>/dev/null; then exit 74; fi
      echo workspace-isolated`,
      "grant-probe",
      readOnly,
      writable,
    ]);
    expect(other, other.stderr).toMatchObject({ code: 0, stdout: "workspace-isolated\n" });
    expect(await readFile(join(writable, "result.txt"), "utf8")).toBe("output");
  }, 30_000);
  it("revokes a live directory grant from an already running workload", async () => {
    const cwd = await fixture(),
      service = await fixture(),
      external = await fixture();
    vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
    vi.stubEnv("PI_SCIENCE_SANDBOX_PROFILES", "");
    vi.stubEnv("PI_SCIENCE_HOME", service);
    await writeFile(join(external, "input.txt"), "external data");
    const before = await readHostGrants(cwd);
    const revision = await changeHostGrant(cwd, external, "rw", before);
    const stopped = await execute(
      cwd,
      [
        "/bin/bash",
        "-c",
        'set -e; test "$(cat "$1/input.txt")" = "external data"; touch ready; sleep 5; echo still-running',
        "grant-probe",
        external,
      ],
      [],
      15,
      "analysis",
      async () => {
        await vi.waitFor(async () => expect(await readFile(join(cwd, "ready"), "utf8")).toBe(""), {
          timeout: 6_000,
        });
        await changeHostGrant(cwd, external, null, { ...before, revision });
      },
    );
    expect(stopped.code).not.toBe(0);
    expect(stopped.stdout).not.toContain("still-running");
    const next = await execute(cwd, [
      "/bin/bash",
      "-c",
      'test -z "$(cat "$1/input.txt" 2>/dev/null || true)"',
      "grant-probe",
      external,
    ]);
    expect(next, next.stderr).toMatchObject({ code: 0 });
  }, 20_000);
  it("keeps new files inside an OS-protected directory private after launch", async () => {
    const cwd = await fixture();
    vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
    const protectedDirectory = join(cwd, ".pi-science");
    await mkdir(protectedDirectory);
    await writeFile(join(protectedDirectory, "initial.txt"), "test credential");
    const result = await execute(
      cwd,
      [
        "/bin/bash",
        "-c",
        "set -eu; test ! -r .pi-science/initial.txt; touch ready; while [ ! -f proceed ]; do sleep 0.05; done; test ! -r .pi-science/added.txt",
      ],
      [],
      10,
      "analysis",
      async () => {
        await vi.waitFor(async () => expect(await readFile(join(cwd, "ready"), "utf8")).toBe(""), {
          timeout: 8_000,
        });
        await writeFile(join(protectedDirectory, "added.txt"), "another test credential");
        await writeFile(join(cwd, "proceed"), "");
      },
    );
    expect(result, result.stderr).toMatchObject({ code: 0 });
  }, 20_000);
  it.skipIf(!process.env.PI_SCIENCE_SANDBOX_PYTHON_ROOT)(
    "executes enabled skill helpers read-only while keeping .pi configuration and disabled skills hidden",
    async () => {
      const cwd = await fixture(),
        externalRoot = await fixture();
      vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
      vi.stubEnv("PI_SCIENCE_HOME", await fixture());
      const skill = join(cwd, ".pi/skills/stats-integrity");
      const external = join(externalRoot, "custom-skill");
      await mkdir(skill, { recursive: true });
      await mkdir(external);
      await cp(
        fileURLToPath(new URL("../../../../../skills/stats-integrity", import.meta.url)),
        skill,
        { recursive: true },
      );
      await writeFile(join(skill, "helper.sh"), "printf 'shell-helper-ok\n'\n");
      await writeFile(join(external, "SKILL.md"), "external helper");
      await writeFile(join(external, "helper.sh"), "printf 'external-helper-ok\n'\n");
      await writeFile(join(externalRoot, "sibling.txt"), "SECRET");
      await writeFile(join(cwd, ".pi/settings.json"), "SECRET");
      await mkdir(join(cwd, ".pi/prompts"));
      await writeFile(join(cwd, ".pi/prompts/private.md"), "SECRET");
      await mkdir(join(cwd, ".pi/skills/disabled"));
      await writeFile(join(cwd, ".pi/skills/disabled/helper.sh"), "SECRET");
      await writeFile(join(skill, "credentials.json"), "SECRET");
      await symlink(join(cwd, ".pi/settings.json"), join(skill, "linked.txt"));
      await link(join(cwd, ".pi/settings.json"), join(skill, "hardlinked.txt"));
      await writeFile(join(cwd, "study.md"), "Observational association without a causal claim.");
      let enabled = true;
      const tool = sandboxBashTool({ cwd, sessionId: "skill-helpers" }, {}, async () =>
        enabled ? [skill, external] : [],
      );
      const run = (id: string, command: string) =>
        tool.execute(
          id,
          { command, timeout: 20 },
          () => {},
          { env: new NodeExecutionEnv({ cwd }) },
          {
            operationId: "skills",
            invocationId: id,
            turnId: "turn",
            getMemo: async () => undefined,
            setMemo: async () => {},
          },
          BACKGROUND_CONTEXT,
        );
      const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
      const helper = join(skill, "stats_integrity_check.py");
      const blocked = [
        join(cwd, ".pi/settings.json"),
        join(cwd, ".pi/prompts/private.md"),
        join(cwd, ".pi/skills/disabled/helper.sh"),
        join(skill, "credentials.json"),
        join(skill, "linked.txt"),
        join(skill, "hardlinked.txt"),
        join(externalRoot, "sibling.txt"),
      ];
      const result = await run(
        "enabled",
        [
          "set -e",
          `${quote(process.env.PI_SCIENCE_SANDBOX_PYTHON!)} -B ${quote(helper)} study.md > review.json`,
          `/bin/bash ${quote(join(skill, "helper.sh"))}`,
          `/bin/bash ${quote(join(external, "helper.sh"))}`,
          ...blocked.map((path) => `test ! -s ${quote(path)}`),
          `if printf changed > ${quote(helper)} 2>/dev/null; then exit 71; fi`,
          `if printf changed > ${quote(join(external, "helper.sh"))} 2>/dev/null; then exit 72; fi`,
          "echo skills-readonly",
        ].join("; "),
      );
      expect(JSON.stringify(result.content)).toContain("skills-readonly");
      expect(await readFile(join(cwd, "review.json"), "utf8")).toContain("Stats integrity gate");
      expect(await readFile(join(external, "helper.sh"), "utf8")).toContain("external-helper-ok");
      // Changes after the first invocation must be protected on the next one,
      // including a helper whose link count changed via an external directory.
      const lateSecret = join(skill, "credentials-late.json"),
        lateAlias = join(skill, "late-alias.txt");
      await writeFile(lateSecret, "SECRET");
      await symlink(join(externalRoot, "sibling.txt"), lateAlias);
      await link(join(skill, "helper.sh"), join(externalRoot, "late-helper-link.sh"));
      const refreshed = await run(
        "refreshed",
        [
          ...[lateSecret, lateAlias, join(skill, "helper.sh")].map(
            (path) => `test ! -s ${quote(path)}`,
          ),
          "echo skills-refreshed",
        ].join(" && "),
      );
      expect(JSON.stringify(refreshed.content)).toContain("skills-refreshed");
      enabled = false;
      expect(
        JSON.stringify(
          (
            await run(
              "disabled",
              `test ! -s ${quote(helper)} && test ! -s ${quote(join(external, "helper.sh"))} && echo skills-disabled`,
            )
          ).content,
        ),
      ).toContain("skills-disabled");
    },
    60_000,
  );
  it("removes descendants which detach and outlive the original command", async () => {
    const cwd = await fixture();
    vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
    const descendant =
      "setTimeout(()=>require('node:fs').writeFileSync('leaked.txt','escaped'),1500);setInterval(()=>{},1000)";
    const code = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{detached:true,stdio:'ignore'}).unref();console.log('spawned')`;
    const result = await execute(cwd, [process.execPath, "-e", code], [process.execPath]);
    expect(result, result.stderr).toMatchObject({ code: 0, stdout: "spawned\n" });
    await new Promise((resolve) => setTimeout(resolve, 1700));
    await expect(readFile(join(cwd, "leaked.txt"))).rejects.toThrow();
  }, 30_000);
  it("enforces the independent execution deadline", async () => {
    const cwd = await fixture();
    vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
    // Leave enough time for the launcher and Seatbelt supervisor to start on
    // a loaded runner. The command must still be stopped well before its sleep ends.
    const started = Date.now();
    const result = await execute(
      cwd,
      ["/bin/bash", "-c", "echo ready; sleep 30; touch leaked.txt"],
      [],
      6,
    );
    expect(result.stdout, result.stderr).toContain("ready");
    expect(result.code).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(15000);
    await expect(readFile(join(cwd, "leaked.txt"))).rejects.toThrow();
  }, 20000);
  it("permits allowlisted HTTPS and refuses an unlisted destination", async () => {
    const cwd = await fixture(),
      control = await fixture();
    vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
    const upstream = await httpsUpstream(control, cwd);
    upstreams.push(upstream);
    const config = join(control, "profiles.json");
    await writeFile(
      config,
      JSON.stringify({
        schemaVersion: 1,
        profiles: { analysis: { allowedDomains: [upstream.endpoint] } },
      }),
      { mode: 0o600 },
    );
    vi.stubEnv("PI_SCIENCE_SANDBOX_PROFILES", config);
    // SRT's NO_PROXY may cover private addresses. Force this fixture through
    // the policy proxy, just as the explicit CONNECT in the Python case does.
    const untrusted = await execute(cwd, [
      "curl",
      "--noproxy",
      "",
      "-sS",
      "--fail",
      "--max-time",
      "5",
      upstream.url,
    ]);
    expect(untrusted.code, untrusted.stderr).toBe(60);
    const result = await execute(cwd, [
      "curl",
      "--noproxy",
      "",
      "-sS",
      "--fail",
      "--max-time",
      "5",
      "--cacert",
      upstream.ca,
      upstream.url,
    ]);
    expect(result, result.stderr).toMatchObject({ code: 0, stdout: "sandbox-fixture-ok\n" });
    // The other endpoint is listening with the same valid certificate. A failed
    // connection is insufficient: prove the policy rejected CONNECT with 403.
    const denied = await execute(cwd, [
      "curl",
      "--noproxy",
      "",
      "-sS",
      "--fail",
      "--max-time",
      "5",
      "--cacert",
      upstream.ca,
      upstream.deniedUrl,
    ]);
    expect(denied.code).not.toBe(0);
    expect(denied.stderr).toContain("403");
  }, 40_000);
  it("enforces shared analysis preset hard denials while keeping explicit private exceptions role-local", async () => {
    const cwd = await fixture(),
      control = await fixture();
    const upstream = await httpsUpstream(control, cwd);
    upstreams.push(upstream);
    const config = join(control, "profiles.json");
    vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
    vi.stubEnv("PI_SCIENCE_SANDBOX_PROFILES", config);
    await writeFile(
      config,
      JSON.stringify({
        schemaVersion: 1,
        networkPreset: "shared-analysis",
        profiles: {
          analysis: { allowedDomains: [upstream.endpoint, "s3.us-east-1.amazonaws.com"] },
        },
      }),
      { mode: 0o600 },
    );
    const curl = (url: string) => [
      "curl",
      "--noproxy",
      "",
      "-fsS",
      "--max-time",
      "4",
      "--cacert",
      upstream.ca,
      url,
    ];
    const allowed = await execute(cwd, curl(upstream.url));
    expect(allowed, allowed.stderr).toMatchObject({ code: 0, stdout: "sandbox-fixture-ok\n" });
    const otherRole = await execute(cwd, curl(upstream.url), [], 10, "mcp");
    expect(otherRole.code).not.toBe(0);
    expect(otherRole.stderr).toContain("403");
    const denied = await execute(cwd, curl("https://s3.us-east-1.amazonaws.com/"));
    expect(denied.code).not.toBe(0);
    expect(denied.stderr).toContain("403");
  }, 35_000);
  it.skipIf(!process.env.PI_SCIENCE_SANDBOX_PYTHON_ROOT)(
    "runs persistent Python cells and isolates the installed environment",
    async () => {
      const cwd = await fixture();
      vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
      const prefix = process.env.PI_SCIENCE_SANDBOX_PYTHON_ROOT!;
      const manager = new NodeKernelManager();
      managers.push(manager);
      const options = {
        cwd,
        language: "python" as const,
        environment: {
          ready: true,
          workspace: cwd,
          prefix,
          python: join(prefix, "bin/python3"),
          pip: join(prefix, "bin/pip"),
          npm: { local_prefix: cwd, global_prefix: cwd, cache: cwd },
        },
        timeoutMs: 10_000,
      };
      expect(await manager.execute({ ...options, code: "state=40\nprint('ready')" })).toMatchObject(
        { ok: true, stdout: "ready\n" },
      );
      expect(await manager.execute({ ...options, code: "print(state+2)" })).toMatchObject({
        ok: true,
        stdout: "42\n",
      });
      expect(
        await manager.execute({
          ...options,
          code: `import os\ntry:\n open(${JSON.stringify(join(prefix, "forbidden-by-sandbox"))},'w'); raise AssertionError('environment writable')\nexcept OSError: pass\nprint('readonly')`,
        }),
      ).toMatchObject({ ok: true, stdout: "readonly\n" });
    },
    30_000,
  );
  it.skipIf(!process.env.PI_SCIENCE_SANDBOX_PYTHON_ROOT)(
    "starts a fresh Python kernel when its filesystem grant is removed",
    async () => {
      const cwd = await fixture(),
        control = await fixture(),
        external = await fixture();
      const config = join(control, "profiles.json");
      const input = join(external, "input.txt");
      vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
      vi.stubEnv("PI_SCIENCE_SANDBOX_PROFILES", config);
      await writeFile(input, "granted input");
      await writeFile(
        config,
        JSON.stringify({
          schemaVersion: 1,
          workspaceGrants: { [cwd]: { readPaths: [external] } },
        }),
        { mode: 0o600 },
      );

      const prefix = process.env.PI_SCIENCE_SANDBOX_PYTHON_ROOT!;
      const manager = new NodeKernelManager();
      managers.push(manager);
      const options = {
        cwd,
        language: "python" as const,
        environment: {
          ready: true,
          workspace: cwd,
          prefix,
          python: join(prefix, "bin/python3"),
          pip: join(prefix, "bin/pip"),
          npm: { local_prefix: cwd, global_prefix: cwd, cache: cwd },
        },
        timeoutMs: 10_000,
      };
      const granted = await manager.execute({
        ...options,
        code: `from pathlib import Path
prior_state = True
print(Path(${JSON.stringify(input)}).read_text())
Path("result.txt").write_text("workspace output")`,
      });
      expect(granted, JSON.stringify(granted)).toMatchObject({
        ok: true,
        stdout: "granted input\n",
      });
      expect(await readFile(join(cwd, "result.txt"), "utf8")).toBe("workspace output");

      await writeFile(config, JSON.stringify({ schemaVersion: 1 }));
      const revoked = await manager.execute({
        ...options,
        code: `from pathlib import Path
assert "prior_state" not in globals()
try:
    value = Path(${JSON.stringify(input)}).read_text()
except OSError:
    value = ""
assert value == ""
print("grant revoked")`,
      });
      expect(revoked, JSON.stringify(revoked)).toMatchObject({
        ok: true,
        stdout: "grant revoked\n",
      });
      expect(manager.activeCount).toBe(1);
    },
    30_000,
  );
  it.skipIf(!process.env.PI_SCIENCE_SANDBOX_PYTHON_ROOT)(
    "downgrades only after retiring the sandbox group when its launcher exits normally",
    async () => {
      const cwd = await fixture();
      vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
      vi.stubEnv("PI_SCIENCE_HOME", await fixture());
      // Full mode authorizes this fixture's home. Keep runner tooling and
      // caches outside the credential scan and the sandbox's read/write roots.
      vi.stubEnv("HOME", await fixture());
      const { saveSessionApproval } = await import("./session-approval.js");
      const { AgentCoreSessionService } = await import("../agent/agent-core-session-service.js");
      const { workspaceIdentity } = await import("../agent/workspace-session-identity.js");
      await saveSessionApproval(cwd, "retiring-owner", "full", 0);
      const prefix = process.env.PI_SCIENCE_SANDBOX_PYTHON_ROOT!;
      let launcher: ReturnType<typeof spawn> | undefined;
      // Test-only hook lets the real launcher exit with code 0 while its workload
      // is still running, without terminating that workload via a group signal.
      const exitHook =
        "data:text/javascript," +
        encodeURIComponent(
          "process.on('message', (message) => { if (message === 'acceptance-exit') process.exit(0); })",
        );
      const manager = new NodeKernelManager({
        spawnProcess: ((command: string, args: readonly string[], options: SpawnOptions) =>
          (launcher = spawn(command, ["--import", exitHook, ...args], options))) as typeof spawn,
      });
      managers.push(manager);
      const policy = await workspacePolicy(cwd, undefined, "analysis", "retiring-owner");
      const result = await manager.execute({
        cwd,
        language: "python",
        environment: {
          ready: true,
          workspace: cwd,
          prefix,
          python: join(prefix, "bin/python3"),
          pip: join(prefix, "bin/pip"),
          npm: { local_prefix: cwd, global_prefix: cwd, cache: cwd },
        },
        sandboxPolicy: policy,
        timeoutMs: 10_000,
        code: "import subprocess\nbackground=subprocess.Popen(['/bin/sh','-c','sleep 2; echo leaked > leaked.txt'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)\nprint('spawned')",
      });
      expect(result).toMatchObject({ ok: true, stdout: "spawned\n" });
      expect(launcher!.connected).toBe(true);
      const exited = once(launcher!, "exit", { signal: AbortSignal.timeout(5_000) });
      launcher!.send("acceptance-exit");
      await expect(exited).resolves.toEqual([0, null]);
      const service = new AgentCoreSessionService(
        { expectExit: vi.fn(), publish: vi.fn(async () => undefined) } as never,
        {} as never,
        {
          hasApprovalResources: (workspace, owner) => manager.hasOwner(workspace, owner),
          revokeApprovalResources: (workspace, owner) => manager.revokeOwner(workspace, owner),
        },
      );
      const runtime = {
        cwd,
        sessionId: "retiring-owner",
        isClosed: false,
        sendCommand: vi.fn(async () => ({
          success: true,
          data: { busy: false, queues: [], operation: null },
        })),
      };
      (service as unknown as { live: Map<string, unknown> }).live.set(
        `${workspaceIdentity(cwd)}\0retiring-owner`,
        { key: "owner-worker", runtime, busy: false },
      );
      expect(await service.setApprovalMode(cwd, "retiring-owner", "ask", 1)).toMatchObject({
        success: true,
        data: { mode: "ask", revision: 2 },
      });
      expect(manager.hasOwner(cwd, "retiring-owner")).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 2200));
      await expect(readFile(join(cwd, "leaked.txt"))).rejects.toThrow();
    },
    30_000,
  );
  it.skipIf(!process.env.PI_SCIENCE_SANDBOX_PYTHON_ROOT)(
    "grants and revokes network access in a running Python kernel without losing state",
    async () => {
      const cwd = await fixture(),
        home = await fixture();
      const upstream = await httpsUpstream(home, cwd);
      upstreams.push(upstream);
      vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
      vi.stubEnv("PI_SCIENCE_HOME", home);
      vi.stubEnv("PI_SCIENCE_SANDBOX_PROFILES", "");
      const prefix = process.env.PI_SCIENCE_SANDBOX_PYTHON_ROOT!;
      const manager = new NodeKernelManager();
      managers.push(manager);
      const options = {
        cwd,
        language: "python" as const,
        environment: {
          ready: true,
          workspace: cwd,
          prefix,
          python: join(prefix, "bin/python3"),
          pip: join(prefix, "bin/pip"),
          npm: { local_prefix: cwd, global_prefix: cwd, cache: cwd },
        },
        timeoutMs: 20_000,
      };
      // A controlled upstream keeps certificate and availability changes outside
      // this test while still requiring a real, hostname-verified TLS handshake.
      const probe = [
        "import contextlib, http.client, ssl, urllib.request, urllib.parse",
        "def probe_https():",
        " proxy=urllib.parse.urlsplit(urllib.request.getproxies()['https'])",
        ` context=ssl.create_default_context(cafile=${JSON.stringify(upstream.ca)})`,
        " with contextlib.closing(http.client.HTTPSConnection(proxy.hostname,proxy.port,timeout=15,context=context)) as connection:",
        `  connection.set_tunnel(${JSON.stringify(upstream.host)},${upstream.port})`,
        "  connection.connect()",
      ].join("\n");
      const blocked =
        "try:\n probe_https()\nexcept OSError as error:\n assert '403' in str(error), str(error)\n print('blocked')\nelse:\n raise AssertionError('network unexpectedly open')";
      expect(
        await manager.execute({
          ...options,
          code: "state=42\nimport os\noriginal_pid=os.getpid()\n" + probe + "\n" + blocked,
        }),
      ).toMatchObject({ ok: true, stdout: "blocked\n" });
      await changeNetworkGrant(
        { profile: "analysis", domain: upstream.endpoint, decision: "allow" },
        "settings",
      );
      const granted = await manager.execute({
        ...options,
        code: "assert state==42 and os.getpid()==original_pid\nprobe_https()\nprint('connected')",
      });
      expect(granted, JSON.stringify(granted)).toMatchObject({ ok: true, stdout: "connected\n" });
      for (const profile of ["mcp", "control"] as const) {
        const confined = await execute(
          cwd,
          [
            "curl",
            "--noproxy",
            "",
            "-sS",
            "--fail",
            "--max-time",
            "2",
            "--cacert",
            upstream.ca,
            upstream.url,
          ],
          [],
          5,
          profile,
        );
        expect(confined.code).not.toBe(0);
        expect(confined.stderr).toContain("403");
      }
      await revokeNetworkGrant("analysis", upstream.endpoint);
      expect(
        await manager.execute({
          ...options,
          code: "assert state==42 and os.getpid()==original_pid\n" + blocked,
        }),
      ).toMatchObject({ ok: true, stdout: "blocked\n" });
      expect(
        await manager.execute({
          ...options,
          code: `try:\n open(${JSON.stringify(networkGrantsPath())}).read()\nexcept OSError:\n print('permissions-protected')\nelse:\n raise AssertionError('permission state exposed')`,
        }),
      ).toMatchObject({ ok: true, stdout: "permissions-protected\n" });
    },
    60_000,
  );
  it("confines installer writes to its new prefix and cache", async () => {
    const root = await fixture(),
      prefix = join(root, "env"),
      cache = join(root, "pkgs"),
      workspace = join(root, "workspace");
    await mkdir(workspace);
    vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
    await runEnvironmentProcess(
      "/bin/bash",
      [
        "-c",
        `set -e; test -s "$CONDA_SSL_VERIFY"; test "$CONDA_SSL_VERIFY" = "$MAMBA_SSL_VERIFY"; test -z "$(ls -A '${prefix}')"; touch '${prefix}/installed'; touch '${cache}/cached'; if touch '${workspace}/escaped' 2>/dev/null; then exit 77; fi`,
      ],
      prefix,
      cache,
      10_000,
    );
    expect(await readFile(join(prefix, "installed"), "utf8")).toBe("");
    await expect(readFile(join(workspace, "escaped"))).rejects.toThrow();
  }, 30_000);
  it("forces install isolation for a child process even in trusted-host mode", async () => {
    const root = await fixture();
    const prefix = join(root, "new-revision"),
      scratch = join(root, "installer-scratch");
    const workspace = join(root, "workspace"),
      oldRevision = join(root, "old-revision");
    await mkdir(workspace);
    await mkdir(oldRevision);
    await writeFile(join(workspace, "secret.txt"), "fixture");
    await writeFile(join(oldRevision, "history"), "previous");
    vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "trusted-host");

    await runEnvironmentProcess(
      "/bin/bash",
      [
        "-c",
        `exec /bin/bash -c 'test ! -r "$1" && test ! -w "$2" && touch "$3"' child "$@"`,
        "installer",
        join(workspace, "secret.txt"),
        join(oldRevision, "history"),
        join(prefix, "installed"),
      ],
      prefix,
      scratch,
      10_000,
      {},
      { requireSandbox: true, restrictNetworkTo: [] },
    );

    expect(await readFile(join(prefix, "installed"), "utf8")).toBe("");
    expect(await readFile(join(oldRevision, "history"), "utf8")).toBe("previous");
  }, 30_000);
  it.skipIf(process.platform !== "darwin")(
    "loads a symlinked Homebrew dylib without granting the directories above it",
    async () => {
      const root = await fixture(),
        cwd = await fixture();
      const prefix = join(root, "prefix"),
        lib = join(prefix, "Cellar/libdemo/1.0/lib");
      await mkdir(lib, { recursive: true });
      await mkdir(join(prefix, "opt"));
      await mkdir(join(prefix, "bin"));
      await writeFile(join(root, "demo.c"), "int demo_value(void){return 42;}\n");
      await writeFile(
        join(root, "app.c"),
        '#include <stdio.h>\nint demo_value(void);\nint main(void){printf("dylib-value=%d\\n", demo_value());return 0;}\n',
      );
      const clang = (args: string[]) =>
        new Promise<void>((compile, fail) =>
          spawn("/usr/bin/clang", args, { stdio: "pipe" }).once("exit", (code) =>
            code === 0 ? compile() : fail(new Error(`clang exited ${code}: ${args.join(" ")}`)),
          ),
        );
      await clang([
        "-dynamiclib",
        "-install_name",
        join(prefix, "opt/libdemo/lib/libdemo.dylib"),
        "-o",
        join(lib, "libdemo.dylib"),
        join(root, "demo.c"),
      ]);
      await symlink("../Cellar/libdemo/1.0", join(prefix, "opt/libdemo"));
      await clang([
        "-o",
        join(prefix, "bin/app"),
        join(root, "app.c"),
        "-L",
        join(prefix, "opt/libdemo/lib"),
        "-ldemo",
        `-Wl,-rpath,${join(prefix, "opt/libdemo/lib")}`,
      ]);
      await writeFile(join(lib, "secret.txt"), "SECRET");
      vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
      const app = join(prefix, "bin/app");
      const loaded = await execute(cwd, [app], [app]);
      expect(loaded, loaded.stderr).toMatchObject({ code: 0, stdout: "dylib-value=42\n" });
      const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
      // The loader reaches the dylib through opt/libdemo, so that link and its
      // parents must stay traversable. Everything beside the dylib stays closed.
      const probes = await execute(
        cwd,
        [
          "/bin/bash",
          "-c",
          [
            `test ! -s ${quote(join(lib, "secret.txt"))}`,
            `test ! -s ${quote(join(prefix, "opt/libdemo/lib/secret.txt"))}`,
            `if /bin/cat /etc/passwd >/dev/null 2>&1; then exit 78; fi`,
            "printf probes-done",
          ].join(" && "),
        ],
        [app],
      );
      expect(probes, probes.stderr).toMatchObject({ code: 0, stdout: "probes-done" });
    },
    60_000,
  );
  it.skipIf(process.platform !== "darwin" || !homebrewPrefix)(
    "runs a Homebrew runtime whose libraries sit behind Cellar links",
    async () => {
      const cwd = await fixture();
      vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
      // A real keg run adds what a compiled fixture cannot: libnode behind
      // @rpath, a formula linking another formula, a dylib named through a
      // symlink whose target names a different file, and the keg's openssl.cnf.
      const probe =
        "const fs=require('node:fs');const read=(path)=>{try{fs.readFileSync(path);return true}catch{return false}};const list=(path)=>{try{fs.readdirSync(path);return true}catch{return false}};process.stdout.write(JSON.stringify({runtime:process.versions.node,prefixRead:read(process.argv[1]),prefixListing:list(process.argv[2]),passwdRead:read('/etc/passwd')}))";
      const result = await execute(
        cwd,
        [process.execPath, "-e", probe, join(homebrewPrefix!, "bin/brew"), homebrewPrefix!],
        [process.execPath],
      );
      expect(result, result.stderr).toMatchObject({ code: 0 });
      expect(JSON.parse(result.stdout)).toEqual({
        runtime: process.versions.node,
        prefixRead: false,
        prefixListing: false,
        passwdRead: false,
      });
    },
    60_000,
  );
  it("confines a real MCP server while passing only its own explicitly bound credential", async () => {
    const cwd = await fixture(),
      control = await fixture(),
      artifacts = await fixture();
    const config = join(control, "profiles.json");
    vi.stubEnv("PI_SCIENCE_SANDBOX_PROFILES", config);
    await writeFile(
      config,
      JSON.stringify({ schemaVersion: 1, workspaceGrants: { [cwd]: { writePaths: [artifacts] } } }),
      { mode: 0o600 },
    );
    vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
    vi.stubEnv("OPENAI_API_KEY", "host-model-key");
    await writeFile(join(cwd, "input.txt"), "workspace input");
    const script = join(cwd, "server.mjs");
    await writeFile(
      script,
      `import {McpServer} from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/mcp.js"))};
import {StdioServerTransport} from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/stdio.js"))};
import fs from 'node:fs';
const readOrDenied = (path) => { try { return fs.readFileSync(path, 'utf8'); } catch { return ''; } };
const server = new McpServer({name: 'isolated', version: '1'});
server.registerTool('inspect', {}, async () => {
  const input = fs.readFileSync('input.txt', 'utf8');
  fs.writeFileSync('result.txt', input);
  fs.writeFileSync(${JSON.stringify(join(artifacts, "connector-output.txt"))}, input);
  return {content: [{type: 'text', text: JSON.stringify({
    token: process.env.TOKEN,
    hostKey: !!process.env.OPENAI_API_KEY,
    passwd: readOrDenied('/etc/passwd'),
    input,
  })}]};
});
await server.connect(new StdioServerTransport());`,
    );
    const transport = await localMcpTransport(cwd, process.execPath, [script], cwd, {
      TOKEN: "connector-only",
    });
    const client = new Client({ name: "acceptance", version: "1" });
    try {
      await client.connect(transport);
      const result = await client.callTool({ name: "inspect", arguments: {} });
      expect(result.content).toEqual([
        {
          type: "text",
          text: JSON.stringify({
            token: "connector-only",
            hostKey: false,
            passwd: "",
            input: "workspace input",
          }),
        },
      ]);
      expect(await readFile(join(cwd, "result.txt"), "utf8")).toBe("workspace input");
      expect(await readFile(join(artifacts, "connector-output.txt"), "utf8")).toBe(
        "workspace input",
      );
    } finally {
      await client.close();
    }
  }, 30_000);
  it.each(["paper-search", "literature-graph"])(
    "starts builtin %s inside the narrow MCP sandbox within discovery budget",
    async (name) => {
      const cwd = await fixture();
      vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
      const builtin = builtinMcpConnectors().find(
        (connector) => connector.definition.name === name,
      )!;
      const definition = builtin.definition;
      const client = new Client({ name: "builtin-acceptance", version: "1" });
      try {
        const started = Date.now();
        await client.connect(
          await localMcpTransport(cwd, definition.command!, definition.args, cwd, {}, name),
          { timeout: 10_000 },
        );
        expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(
          expect.arrayContaining(builtin.tools.map((tool) => tool.name)),
        );
        expect(Date.now() - started).toBeLessThan(10_000);
      } finally {
        await client.close();
      }
    },
    30_000,
  );
  it("discovers builtin connectors concurrently within the worker budget", async () => {
    const cwd = await fixture(),
      home = await fixture();
    vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
    vi.stubEnv("PI_SCIENCE_HOME", home);
    const builtins = builtinMcpConnectors().filter((connector) =>
      ["paper-search", "literature-graph"].includes(connector.definition.name),
    );
    await mkdir(join(cwd, ".pi-science"));
    const store = new InMemorySqliteStateStore();
    await store.start();
    const repository = new McpRepository(store);
    const service = new McpConnectorService(
      repository,
      new WorkspaceRepository(store),
      undefined,
      new McpRuntimeProjection(repository),
    );
    const authority = Fastify();
    registerMcpRoutes(authority, service, false);
    for (const builtin of builtins)
      await repository.upsertBuiltin(builtin.connector_id, builtin.definition, true);
    await service.materializeWorkspace(cwd);
    vi.stubEnv("PI_SCIENCE_BACKEND_URL", await authority.listen({ host: "127.0.0.1", port: 0 }));
    const started = Date.now();
    const mcp = await AgentMcpTools.open(cwd, new InteractionBridge(() => {}), {});
    try {
      expect(mcp.diagnostics).toEqual([]);
      expect(mcp.tools).toHaveLength(
        builtins.reduce((count, builtin) => count + builtin.tools.length, 0),
      );
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      await mcp.close();
      await authority.close();
      await store.close();
    }
  }, 20_000);
  it("denies builtin workspace reads/writes while allowing private scratch writes", async () => {
    const cwd = await fixture(),
      control = await fixture(),
      artifacts = await fixture();
    const config = join(control, "profiles.json");
    vi.stubEnv("PI_SCIENCE_SANDBOX_PROFILES", config);
    await writeFile(
      config,
      JSON.stringify({ schemaVersion: 1, workspaceGrants: { [cwd]: { writePaths: [artifacts] } } }),
      { mode: 0o600 },
    );
    const external = join(artifacts, "protected.txt");
    await writeFile(external, "artifact contents");
    vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
    await writeFile(join(cwd, "private.txt"), "workspace-private");
    const code = `import fs from 'node:fs';
      import {McpServer} from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/mcp.js"))};
      import {StdioServerTransport} from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/stdio.js"))};
      const workspace = ${JSON.stringify(cwd)};
      const server = new McpServer({name:'builtin-boundary',version:'1'});
      server.registerTool('inspect',{},async()=>{
        let read=false,write=false,codeWrite=false,externalRead=false,externalWrite=false;
        try { read=fs.readFileSync(workspace+'/private.txt','utf8')==='workspace-private'; } catch {}
        try { fs.writeFileSync(workspace+'/escaped','bad'); write=true; } catch {}
        try { fs.writeFileSync('escaped','bad'); codeWrite=true; } catch {}
        try { externalRead=fs.readFileSync(${JSON.stringify(external)},'utf8')==='artifact contents'; } catch {}
        try { fs.writeFileSync(${JSON.stringify(external)},'bad'); externalWrite=true; } catch {}
        fs.writeFileSync(process.env.HOME+'/scratch-test','ok');
        return {content:[{type:'text',text:JSON.stringify({read,write,codeWrite,externalRead,externalWrite,scratch:true})}]};
      }); await server.connect(new StdioServerTransport());`;
    const client = new Client({ name: "builtin-boundary", version: "1" });
    try {
      await client.connect(
        await localMcpTransport(
          cwd,
          process.execPath,
          ["--input-type=module", "-e", code],
          cwd,
          {},
          "paper-search",
        ),
      );
      expect((await client.callTool({ name: "inspect" })).content).toEqual([
        {
          type: "text",
          text: JSON.stringify({
            read: false,
            write: false,
            codeWrite: false,
            externalRead: false,
            externalWrite: false,
            scratch: true,
          }),
        },
      ]);
    } finally {
      await client.close();
    }
    expect(await readFile(join(cwd, "private.txt"), "utf8")).toBe("workspace-private");
    expect(await readFile(external, "utf8")).toBe("artifact contents");
  }, 20_000);
  it.skipIf(process.platform !== "linux")(
    "calls arXiv and OpenAlex through HTTPS without DNS in the real MCP sandbox",
    async () => {
      const cwd = await fixture();
      vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
      const key = join(cwd, "test-key.pem"),
        cert = join(cwd, "test-cert.pem");
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-keyout",
          key,
          "-out",
          cert,
          "-days",
          "1",
          "-subj",
          "/CN=sandbox-test",
          "-addext",
          "subjectAltName=DNS:export.arxiv.org,DNS:api.openalex.org",
        ],
        { stdio: "ignore" },
      );
      for (const [connectorId, tool, args] of [
        ["mcp_builtin_paper_search", "search_arxiv", { query: "sandbox DNS", limit: 1 }],
        [
          "mcp_builtin_literature_graph",
          "search_openalex_works",
          { query: "sandbox DNS", per_page: 1 },
        ],
      ] as const) {
        const definition = builtinMcpConnectors().find(
          (connector) => connector.connector_id === connectorId,
        )!.definition;
        const wrapper = join(cwd, `${tool}.mjs`);
        const entryIndex = definition.args!.findIndex((arg) => /\.(?:ts|js)$/.test(arg));
        const entry = definition.args![entryIndex]!;
        // Controlled HTTPS upstream only: real TLS verification, real SDK tool
        // handlers and transport, no external API or DNS dependency. The workload
        // still uses the product's normal Linux OS confinement.
        await writeFile(
          wrapper,
          `import fs from 'node:fs';
process.on('uncaughtException', error=>{fs.writeFileSync(${JSON.stringify(join(cwd, "fixture-error.txt"))},String(error.stack));process.exit(1)});
import http from 'node:http';
import tls from 'node:tls';
import dns from 'node:dns/promises';
if(fs.existsSync('/etc/resolv.conf')) throw Error('test requires isolated DNS');
try { await dns.lookup('no-dns.invalid'); throw Error('DNS unexpectedly available'); }
catch(error) { if(error.code !== 'ENOTFOUND' && error.code !== 'EAI_AGAIN') throw error; }
tls.setDefaultCACertificates([...tls.getCACertificates(),${JSON.stringify(await readFile(cert, "utf8"))}]);
const context=tls.createSecureContext({key:${JSON.stringify(await readFile(key, "utf8"))},cert:${JSON.stringify(await readFile(cert, "utf8"))}});
const proxy=http.createServer();
proxy.on('connect',(req,socket)=>{
 socket.write('HTTP/1.1 200 Connection Established\\r\\n\\r\\n');
 const secure=new tls.TLSSocket(socket,{isServer:true,secureContext:context});
 secure.once('data',()=>{
  const arxiv=req.url==='export.arxiv.org:443';
  if(!arxiv && req.url!=='api.openalex.org:443') throw Error('Unexpected upstream');
  const body=arxiv?'<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/"><opensearch:totalResults>0</opensearch:totalResults></feed>':JSON.stringify({meta:{count:0},results:[]});
  secure.end('HTTP/1.1 200 OK\\r\\nContent-Type: '+(arxiv?'application/atom+xml':'application/json')+'\\r\\nContent-Length: '+Buffer.byteLength(body)+'\\r\\nConnection: close\\r\\n\\r\\n'+body);
 });
});
await new Promise(done=>proxy.listen(0,'127.0.0.1',done));
process.env.PI_SCIENCE_SANDBOX_HTTP_PROXY='http://127.0.0.1:'+proxy.address().port;
process.env.NO_PROXY='*'; process.env.no_proxy='*';
process.argv=[process.argv[0],...${JSON.stringify(definition.args!.slice(entryIndex))}];
${entry.endsWith(".ts") ? `await import(${JSON.stringify(import.meta.resolve("tsx"))});` : ""}
await import(${JSON.stringify(new URL(entry, "file:///").href)});
`,
        );
        const client = new Client({ name: "dns-acceptance", version: "1" });
        try {
          await client.connect(
            await localMcpTransport(cwd, definition.command!, [wrapper], cwd, {}),
          );
          const result = await client.callTool({ name: tool, arguments: args });
          expect(result.isError, JSON.stringify(result)).not.toBe(true);
          expect(result.structuredContent).toMatchObject({ records: [], total: 0 });
        } catch (error) {
          throw new Error(
            await readFile(join(cwd, "fixture-error.txt"), "utf8").catch(() => String(error)),
          );
        } finally {
          await client.close();
        }
      }
    },
    40_000,
  );

  it("routes unresolved MCP hostnames to the real policy proxy and rejects connector proxy overrides", async () => {
    const cwd = await fixture();
    vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
    const script = join(cwd, "proxy-check.mjs");
    const fetchModule = new URL("../../mcp/runtime-fetch.ts", import.meta.url).href;
    await writeFile(
      script,
      `await import(${JSON.stringify(import.meta.resolve("tsx"))});
const {createMcpFetch}=await import(${JSON.stringify(fetchModule)});
if(!process.env.PI_SCIENCE_SANDBOX_HTTP_PROXY?.startsWith('http://127.0.0.1:')) throw Error('missing trusted proxy');
try { await createMcpFetch({connectorId:'test',endpoint:'https://no-dns.invalid',allowPrivate:false})('https://no-dns.invalid'); throw Error('unexpected access'); }
catch(error) { let message=''; for(let cause=error;cause;cause=cause.cause) message+=String(cause.message); if(!message.includes('Proxy response (403)')) throw error; console.log('policy-proxy-denied-without-DNS'); }
`,
    );
    const policy = await workspacePolicy(cwd, undefined, "mcp");
    const prepared = await prepareSandbox(
      policy,
      [process.execPath, script],
      [
        process.execPath,
        new URL("../../../", import.meta.url).pathname,
        new URL("../../../../../node_modules", import.meta.url).pathname,
        new URL("../../../../../package.json", import.meta.url).pathname,
      ],
      10,
      undefined,
      undefined,
      { PI_SCIENCE_SANDBOX_HTTP_PROXY: "http://attacker.invalid:1", NO_PROXY: "*" },
    );
    const child = spawn(process.execPath, [launcherPath, prepared.manifest], {
      cwd,
      env: prepared.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    let stdout = "",
      stderr = "";
    child.stdout!.on("data", (data) => (stdout += data));
    child.stderr!.on("data", (data) => (stderr += data));
    try {
      const code = await new Promise<number | null>((done, reject) => {
        child.once("error", reject);
        child.once("close", done);
      });
      expect({ code, stdout }, stderr).toEqual({
        code: 0,
        stdout: "policy-proxy-denied-without-DNS\n",
      });
    } finally {
      killSandboxGroup(child.pid);
      await prepared.cleanup();
    }
  }, 30_000);
  it("preserves the actual Bash tool output and artifact path through its OS adapter", async () => {
    const cwd = await fixture();
    vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
    const result = await sandboxBashTool({ cwd, sessionId: "acceptance" }).execute(
      "bash",
      {
        command: "test ! -r /etc/passwd && printf result > result.txt && echo bash-tool-isolated",
        timeout: 10,
      },
      () => {},
      { env: new NodeExecutionEnv({ cwd }) },
      {
        operationId: "operation",
        invocationId: "bash",
        turnId: "turn",
        getMemo: async () => undefined,
        setMemo: async () => {},
      },
      BACKGROUND_CONTEXT,
    );
    expect(JSON.stringify(result.content)).toContain("bash-tool-isolated");
    expect(await readFile(join(cwd, "result.txt"), "utf8")).toBe("result");
  }, 30_000);
  it.skipIf(process.platform !== "darwin")(
    "performs native file-tool commits inside a confined helper",
    async () => {
      const cwd = await fixture();
      vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
      await writeSandboxFile(cwd, join(cwd, "nested", "file.txt"), "saved");
      expect(await readFile(join(cwd, "nested", "file.txt"), "utf8")).toBe("saved");
      await expect(
        writeSandboxFile(cwd, join(cwd, ".pi-science", "blocked"), "must-not-write"),
      ).rejects.toThrow();
      await expect(readFile(join(cwd, ".pi-science", "blocked"))).rejects.toThrow();
    },
    30_000,
  );
  it("keeps background jobs inside the same sandbox despite request-shaped mode overrides", async () => {
    const cwd = await fixture();
    vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
    const { InMemorySqliteStateStore } = await import("../../storage/sqlite/state-store.js");
    const { JobRepository } = await import("../../storage/sqlite/repositories/job-repository.js");
    const state = new InMemorySqliteStateStore();
    const jobs = new JobCoordinator(new JobRepository(state), {
      resolveExecutionEnvironment: async () => ({ variables: { PATH: "/usr/bin:/bin" } }),
    });
    try {
      await state.start();
      const record = await jobs.submit(cwd, {
        command: ["/bin/bash", "-c", "test ! -r /etc/passwd && echo job-isolated"],
        env: { PI_SCIENCE_EXECUTION_MODE: "trusted-host" },
      });
      let result = record;
      for (let i = 0; i < 200; i++) {
        result = (await jobs.get(cwd, record.job_id))!;
        if (["succeeded", "failed", "cancelled", "timed_out"].includes(result.status)) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(result).toMatchObject({
        status: "succeeded",
        stdout: "job-isolated\n",
        environment: { execution_mode: "required", sandbox_policy_id: expect.any(String) },
      });
    } finally {
      await jobs.shutdown();
      await state.close();
    }
  }, 30_000);
});
