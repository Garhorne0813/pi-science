/** Trusted shell entry point: fence the group before it can run workload code. */
const { bindWorkspaceWriter } = await import(
  import.meta.url.endsWith(".ts")
    ? "./workspace-execution-capture.ts"
    : "./workspace-execution-capture.js"
);
const [path, id, pid] = process.argv.slice(2);
await bindWorkspaceWriter(path!, id!, pid ? Number(pid) : process.ppid, Boolean(pid));
