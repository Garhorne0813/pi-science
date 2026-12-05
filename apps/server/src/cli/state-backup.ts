import { parseArgs } from "node:util";
import {
  backupState,
  restoreStateBackup,
  verifyStateBackup,
} from "../storage/sqlite/state-backup.js";

const usage = [
  "state-backup backup --source-home PATH --bundle NEW_DIRECTORY",
  "state-backup verify --bundle PATH",
  "state-backup restore --bundle PATH --target-home NEW_DIRECTORY",
].join("\n");

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  const { values } = parseArgs({
    args,
    options: {
      bundle: { type: "string" },
      "source-home": { type: "string" },
      "target-home": { type: "string" },
    },
  });
  const { bundle, "source-home": sourceHome, "target-home": targetHome } = values;
  if (!bundle) throw new Error(usage);
  const started = performance.now();
  let manifest;
  if (command === "backup" && sourceHome && !targetHome)
    manifest = await backupState(sourceHome, bundle);
  else if (command === "verify" && !sourceHome && !targetHome)
    manifest = await verifyStateBackup(bundle);
  else if (command === "restore" && targetHome && !sourceHome)
    manifest = await restoreStateBackup(bundle, targetHome);
  else throw new Error(usage);
  process.stdout.write(
    JSON.stringify({ ...manifest, elapsedMs: Math.round(performance.now() - started) }) + "\n",
  );
}

main().catch((error: unknown) => {
  process.stderr.write(
    (error instanceof Error ? error.message : "State backup operation failed") + "\n",
  );
  process.exitCode = 1;
});
