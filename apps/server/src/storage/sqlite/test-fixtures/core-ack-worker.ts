import { parentPort, workerData } from "node:worker_threads";
import { BACKGROUND_CONTEXT, list, value } from "@earendil-works/pi-agent-core/node";
import { SqliteCoreSessionRepo } from "../../../runtime/agent/sqlite-core-session-repo.js";
import {
  CoreStorageBridge,
  type CoreStorageResponse,
} from "../../../runtime/agent/worker/core-storage-bridge.js";

const { cwd, loseBoth } = workerData as { cwd: string; loseBoth: boolean };
const port = parentPort!;
const bridge = new CoreStorageBridge((request) => port.postMessage(request), 1_000);
port.on("message", (response: CoreStorageResponse) => bridge.receive(response));
const repo = new SqliteCoreSessionRepo(cwd, bridge.request);
let session = await repo.create({});
const items = list<string>("fixture", "items");
let fenced = false;
try {
  await session.appendList(items, "original", BACKGROUND_CONTEXT);
} catch (error) {
  if (!loseBoth) throw error;
  try {
    await session.appendList(items, "must not write", BACKGROUND_CONTEXT);
  } catch (error) {
    fenced = /Reopen the Core session/.test(String(error));
  }
  const oldSession = session;
  session = await repo.open(session.metadata);
  if (session === oldSession) throw new Error("Core repo reused a fenced handle");
  await oldSession.close(BACKGROUND_CONTEXT);
}
const setting = value<string>("fixture", "setting");
await session.setValue(setting, "next", BACKGROUND_CONTEXT);
const meta = await repo.metadata(session.metadata.id);
port.postMessage({
  done: true,
  fenced,
  entries: (await session.readList(items, {}, BACKGROUND_CONTEXT)).map((row) => row.value),
  setting: await session.getValue(setting, BACKGROUND_CONTEXT),
  nextSeq: meta?.nextSeq,
});
await repo.close(BACKGROUND_CONTEXT);
