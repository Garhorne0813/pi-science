import { cp, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { packagedSkillsRoot } from "../../catalog/skill-sources.js";
import { discoverRaw } from "../../catalog/skill-catalog.js";
import { seedWorkspaceAssets } from "../agent/runtime-config.js";

const roots: string[] = [];

async function workspace() {
  const cwd = await mkdtemp(join(tmpdir(), "pi-skill-seed-"));
  roots.push(cwd);
  return cwd;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("workspace initialization and legacy skill discovery", () => {
  it("does not copy packaged skills or create AGENTS.md", async () => {
    const cwd = await workspace();
    seedWorkspaceAssets(cwd);
    expect((await lstat(join(cwd, ".pi-science"))).isDirectory()).toBe(true);
    await expect(lstat(join(cwd, ".pi"))).rejects.toHaveProperty("code", "ENOENT");
    await expect(lstat(join(cwd, "AGENTS.md"))).rejects.toHaveProperty("code", "ENOENT");
    const records = await discoverRaw(cwd);
    expect(records.find((skill) => skill.metadata.name === "auto-research")?.source).toBe(
      "builtin",
    );
  });

  it("ignores verified legacy mirrors and preserves every byte across repeated initialization", async () => {
    const cwd = await workspace();
    const source = join(packagedSkillsRoot(), "auto-research");
    const copy = join(cwd, ".pi/skills/auto-research");
    await cp(source, copy, { recursive: true });
    const sameName = async () =>
      (await discoverRaw(cwd)).filter((record) => record.metadata.name === "auto-research");
    expect((await sameName()).map((record) => record.source)).toEqual(["builtin"]);

    const custom = join(copy, "references/custom.md");
    await writeFile(custom, "Workspace notes");
    seedWorkspaceAssets(cwd);
    seedWorkspaceAssets(cwd);

    expect(await readFile(custom, "utf8")).toBe("Workspace notes");
    expect(await readFile(join(copy, "SKILL.md"))).toEqual(
      await readFile(join(source, "SKILL.md")),
    );
    expect((await sameName()).map((record) => record.source)).toEqual(["project", "builtin"]);
  });

  it.skipIf(process.platform === "win32")(
    "leaves .pi untouched and retains the legacy metadata guard",
    async () => {
      const cwd = await workspace();
      const outside = await workspace();
      await mkdir(join(outside, "skills"));
      await writeFile(join(outside, "skills", "keep.txt"), "External data");
      await symlink(outside, join(cwd, ".pi"));
      await symlink(outside, join(cwd, ".pi-science"));
      await writeFile(join(cwd, "AGENTS.md"), "Project instructions");

      seedWorkspaceAssets(cwd);

      expect((await lstat(join(cwd, ".pi"))).isSymbolicLink()).toBe(true);
      expect((await lstat(join(cwd, ".pi-science"))).isDirectory()).toBe(true);
      expect(await readFile(join(outside, "skills", "keep.txt"), "utf8")).toBe("External data");
      expect(await readFile(join(cwd, "AGENTS.md"), "utf8")).toBe("Project instructions");
    },
  );
});
