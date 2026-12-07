import { mkdir, mkdtemp, writeFile, link, symlink, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import { readRegularFile } from "./file-read.js";
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open) };
});
let root: string;
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (root) await rm(root, { recursive: true, force: true });
});
it.skipIf(process.platform !== "linux")(
  "reads bounded regular bytes and refuses hardlinks, aliases and linked parents",
  async () => {
    await mkdir(resolve("../../.runtime"), { recursive: true });
    root = await mkdtemp(join(resolve("../../.runtime"), "regular-read-"));
    const file = join(root, "file.txt");
    await writeFile(file, "safe");
    expect((await readRegularFile(file, 4)).toString()).toBe("safe");
    await expect(readRegularFile(file, 3)).rejects.toThrow("bounded");
    await symlink(file, join(root, "alias"));
    await expect(readRegularFile(join(root, "alias"), 4)).rejects.toThrow();
    await symlink(root, join(root, "parent"));
    await expect(readRegularFile(join(root, "parent/file.txt"), 4)).rejects.toThrow();
    await link(file, join(root, "hard"));
    await expect(readRegularFile(file, 4)).rejects.toThrow("single-link");
  },
);

it.skipIf(process.platform !== "darwin")(
  "reads through the system temporary directory alias while refusing local aliases",
  async () => {
    root = await mkdtemp("/tmp/pi-science-native-alias-");
    const file = join(root, "file.txt");
    await writeFile(file, "fixture");
    expect((await readRegularFile(file, 7)).toString()).toBe("fixture");
    const linked = join(root, "linked");
    await symlink(root, linked, "dir");
    await expect(readRegularFile(join(linked, "file.txt"), 7)).rejects.toThrow();
  },
);

it.skipIf(process.platform !== "win32")(
  "reads through the native Windows temporary-directory spelling and rejects junctions",
  async () => {
    // Hosted runners can supply TEMP through an NTFS short name. Keep the
    // original spelling so this also tests the path the service receives.
    root = await mkdtemp(join(tmpdir(), "pi-skill-temp-"));
    const canonical = await realpath(root);
    if (relative(root, canonical))
      console.info("Windows TEMP directory spelling: %s → %s", root, canonical);
    const file = join(root, "SKILL.md");
    await writeFile(file, "fixture");
    const read = await readRegularFile(file, 7);
    expect(read.toString(), `${root} resolves to ${canonical}`).toBe("fixture");
    expect(await readRegularFile(file.replaceAll("\\", "/"), 7)).toEqual(read);
    expect(await readRegularFile(join(canonical, "SKILL.md"), 7)).toEqual(read);

    const linked = join(canonical, "linked");
    await symlink(canonical, linked, "junction");
    await expect(readRegularFile(join(linked, "SKILL.md"), 7)).rejects.toThrow();
  },
);

it("reads bounded regular files and rejects hardlink aliases on the native platform", async () => {
  await mkdir(resolve("../../.runtime"), { recursive: true });
  root = await mkdtemp(join(resolve("../../.runtime"), "native-read-"));
  const secret = join(root, ".env");
  const alias = join(root, "innocent.txt");
  await writeFile(secret, "SECRET");
  expect((await readRegularFile(secret, 6)).toString()).toBe("SECRET");
  await expect(readRegularFile(secret, 5)).rejects.toThrow("bounded");
  const linkedParent = join(root, "linked-parent");
  await symlink(root, linkedParent, process.platform === "win32" ? "junction" : "dir");
  await expect(readRegularFile(join(linkedParent, ".env"), 6)).rejects.toThrow();
  await link(secret, alias);
  await expect(readRegularFile(alias, 16)).rejects.toThrow("single-link");
  await expect(readRegularFile(secret, 16)).rejects.toThrow("single-link");
});

it("revalidates the native descriptor when a hardlink appears during open or read", async () => {
  await mkdir(resolve("../../.runtime"), { recursive: true });
  root = await mkdtemp(join(resolve("../../.runtime"), "native-race-"));
  // Exercise the native fallback locally too; native CI uses the actual OS.
  if (process.platform === "linux")
    vi.stubGlobal(
      "process",
      new Proxy(process, {
        get(target, key, receiver) {
          return key === "platform" ? "darwin" : Reflect.get(target, key, receiver);
        },
      }),
    );
  const actualOpen = vi.mocked(fs.open).getMockImplementation()!;
  for (const phase of ["open", "read"]) {
    const file = join(root, `${phase}.txt`);
    const alias = join(root, `${phase}-alias`);
    await writeFile(file, "SECRET");
    vi.mocked(fs.open).mockImplementationOnce(async (...args) => {
      const handle = await actualOpen(...args);
      if (phase === "open") await link(file, alias);
      else {
        const read = handle.read.bind(handle);
        vi.spyOn(handle, "read").mockImplementationOnce(
          async (...args: Parameters<typeof read>) => {
            const result = await read(...args);
            await link(file, alias);
            return result;
          },
        );
      }
      return handle;
    });
    await expect(readRegularFile(file, 16)).rejects.toThrow(
      phase === "open" ? "single-link" : "changed during capture",
    );
  }
});
