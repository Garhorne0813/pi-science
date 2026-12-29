import { mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

if (process.platform === "win32") {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const source = join(root, "native/workspace-writer-windows.cs");
  const output = join(root, "dist/native/workspace-writer-windows.exe");
  const previous = await stat(output).catch(() => undefined);
  if (!previous || previous.mtimeMs < (await stat(source)).mtimeMs) {
    const compiler = join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    await mkdir(dirname(output), { recursive: true });
    const temporary = `${output}.${process.pid}.exe`;
    try {
      execFileSync(compiler, ["/nologo", "/optimize+", "/platform:anycpu", `/out:${temporary}`, source], { stdio: "inherit", timeout: 60000 });
      await rename(temporary, output);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
