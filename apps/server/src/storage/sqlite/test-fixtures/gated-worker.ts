import "../sqlite-worker.js";
import { getEventListeners } from "node:events";
import { existsSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { parentPort } from "node:worker_threads";
import type { SqliteRequest } from "../protocol.js";

if (!parentPort) throw new Error("SQLite fixture requires a worker port");
const port = parentPort;
const dispatch = getEventListeners(port, "message")[0] as (request: SqliteRequest) => void;
port.off("message", dispatch);

let queue = Promise.resolve();
port.on("message", (request: SqliteRequest) => {
  if (request.type === "get" && request.sql === "SELECT 1 /* stall */") return;
  queue = queue.then(async () => {
    if ((request.type === "run" || request.type === "get") && request.sql.endsWith("/* gate */")) {
      const releasePath = request.params[0];
      if (typeof releasePath !== "string") throw new Error("SQLite fixture requires a gate path");
      while (!existsSync(releasePath)) await setTimeout(10);
      dispatch({ ...request, params: request.params.slice(1) });
    } else {
      dispatch(request);
    }
  });
});
