import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SCENARIOS } from "./ui-verify/scenarios.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const distDir = path.join(repoRoot, "frontend/dist");

// Keep in sync with `projects` in frontend/playwright.visual.config.ts.
const VISUAL_PROJECTS = ["desktop-light", "desktop-dark", "desktop-lg", "mobile", "tablet", "wide"];

function spawnInherit(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: repoRoot, stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  return 1;
}

function parseArgs(argv) {
  // pnpm forwards its own "--" separator, so the first token is often not a flag.
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  const options = { projects: [], noBuild: false, list: false };
  const valueOf = (flag, index) => {
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) return { error: `Missing value for ${flag}.` };
    return { value };
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--no-build") options.noBuild = true;
    else if (arg === "--list") options.list = true;
    else if (arg === "--scenario") {
      const { value, error } = valueOf("--scenario", index);
      if (error) return { error };
      options.scenario = value;
      index += 1;
    } else if (arg === "--project") {
      const { value, error } = valueOf("--project", index);
      if (error) return { error };
      if (!VISUAL_PROJECTS.includes(value)) {
        return { error: `Unknown project "${value}". Valid projects: ${VISUAL_PROJECTS.join(", ")}.` };
      }
      options.projects.push(value);
      index += 1;
    } else return { error: `Unknown option "${arg}". Supported: --scenario <name>, --project <name>, --no-build, --list.` };
  }
  return options;
}

function printScenarioList() {
  const lines = [`Registered scenarios (${Object.keys(SCENARIOS).length}):`];
  for (const [name, scenario] of Object.entries(SCENARIOS)) {
    lines.push(`  ${name}`);
    lines.push(`    description: ${scenario.description}`);
    lines.push(`    spec: ${scenario.spec}`);
    lines.push(`    grep: ${scenario.grep}`);
  }
  lines.push(`Projects: ${VISUAL_PROJECTS.join(", ")}`);
  process.stdout.write(`${lines.join("\n")}\n`);
}

async function run() {
  const options = parseArgs(process.argv.slice(2));
  if (options.error) return fail(options.error);
  if (options.list) {
    printScenarioList();
    return 0;
  }
  const name = options.scenario;
  const scenario = name === undefined ? undefined : SCENARIOS[name];
  if (!scenario) {
    const problem = name === undefined ? "Missing --scenario <name>." : `Unknown scenario "${name}".`;
    return fail(`${problem} Registered scenarios: ${Object.keys(SCENARIOS).join(", ")}`);
  }
  if (options.noBuild) {
    if (!existsSync(path.join(distDir, "index.html"))) {
      return fail("--no-build requires an existing frontend/dist build. Run `pnpm --filter frontend build` first or omit --no-build.");
    }
  } else {
    const buildCode = await spawnInherit("pnpm", ["--filter", "frontend", "build"]);
    if (buildCode !== 0) return buildCode;
  }
  const args = [
    "--filter", "frontend", "exec", "playwright", "test",
    "--config", "playwright.visual.config.ts",
    scenario.spec,
    "--grep", scenario.grep,
  ];
  for (const project of options.projects) args.push("--project", project);
  return spawnInherit("pnpm", args);
}

process.exitCode = await run();
