import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseSkill,
  catalog,
  discoverRaw,
  getSkillContent,
  validateDirectory,
} from "./skill-catalog.js";

describe("skill-catalog", () => {
  let tempDir: string;
  let oldSkillsDir: string | undefined;
  let cleanupDirs: string[] = [];

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "skill-test-"));
    oldSkillsDir = process.env.PI_SCIENCE_SKILLS_DIR;
    // Point builtin skills at the temp dir so we never scan real project skills.
    process.env.PI_SCIENCE_SKILLS_DIR = tempDir;
    cleanupDirs = [];
  });

  afterEach(async () => {
    if (oldSkillsDir === undefined) delete process.env.PI_SCIENCE_SKILLS_DIR;
    else process.env.PI_SCIENCE_SKILLS_DIR = oldSkillsDir;
    await Promise.all(
      cleanupDirs.map((dir) =>
        rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
      ),
    );
    await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("parses multiline front matter and nested metadata", async () => {
    const skillDir = join(tempDir, "demo");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      "---\nname: demo\ndescription: >\n  A multiline description\n  that is folded by YAML.\nversion: 1.2.3\ncategory: analysis\nrequirements:\n  - python\n  - name: numpy\n    kind: package\nthird_party:\n  - kind: library\n    name: NumPy\n    license: BSD-3-Clause\n---\n\n# Demo\n",
      "utf8",
    );
    const record = await parseSkill(join(skillDir, "SKILL.md"), "project", tempDir);
    expect(record.validation.valid).toBe(true);
    expect(record.metadata.description).toBe("A multiline description that is folded by YAML.\n");
    expect(record.metadata.requirements.map((r) => r.name)).toEqual(["python", "numpy"]);
    expect(record.metadata.requirements[1]?.kind).toBe("package");
    expect(record.metadata.third_party[0]?.name).toBe("NumPy");
    expect(record.digest).toBeTruthy();
    expect(record.skillId).toBeTruthy();
  });

  it("reports invalid front matter without crashing", async () => {
    const skillDir = join(tempDir, "bad");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      "---\nname: Bad Name\ndescription: [\n---\n",
      "utf8",
    );
    const record = await parseSkill(join(skillDir, "SKILL.md"), "project", tempDir);
    expect(record.validation.valid).toBe(false);
    expect(record.validation.errors.length).toBeGreaterThan(0);
  });

  it("preserves the fallback name rules for invalid metadata", async () => {
    const skillDir = join(tempDir, "draft");
    await mkdir(skillDir);
    const path = join(skillDir, "SKILL.md");
    await writeFile(path, "---\nname: ' _Draft report---'\ndescription: Draft workflow\n---\n");
    const record = await parseSkill(path, "project", tempDir);
    expect(record.validation.valid).toBe(false);
    expect(record.metadata.name).toBe("draft-report");
  });

  it("catalog prefers project skill over duplicate builtin", async () => {
    // project skill
    const projectSkillDir = join(tempDir, ".pi", "skills", "same");
    await mkdir(projectSkillDir, { recursive: true });
    await writeFile(
      join(projectSkillDir, "SKILL.md"),
      "---\nname: same\ndescription: Project copy\n---\n",
      "utf8",
    );

    // builtin skill (same name) in a separate temp dir
    const builtinDir = await mkdtemp(join(tmpdir(), "skill-builtin-"));
    cleanupDirs.push(builtinDir);
    process.env.PI_SCIENCE_SKILLS_DIR = builtinDir;
    const builtinSkillDir = join(builtinDir, "same");
    await mkdir(builtinSkillDir, { recursive: true });
    await writeFile(
      join(builtinSkillDir, "SKILL.md"),
      "---\nname: same\ndescription: Builtin copy\n---\n",
      "utf8",
    );

    const records = await catalog(tempDir);
    const same = records.find((r) => r.name === "same");
    expect(same).toBeDefined();
    expect(same?.source).toBe("project");
    expect(same?.description).toBe("Project copy");
  });

  it("discovers all skill sources from native temporary paths and keeps project precedence", async () => {
    const workspace = join(tempDir, "project");
    const home = join(tempDir, "user-profile");
    const builtin = join(tempDir, "packaged");
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_SCIENCE_SKILLS_DIR", builtin);
    try {
      for (const [root, description] of [
        [join(workspace, ".pi", "skills"), "Project skill"],
        [join(home, ".pi", "agent", "skills"), "User skill"],
        [builtin, "Built-in skill"],
      ] as const) {
        const directory = join(root, "native-path-example");
        await mkdir(directory, { recursive: true });
        await writeFile(
          join(directory, "SKILL.md"),
          `---\nname: native-path-example\ndescription: ${description}\nlicense: MIT\n---\n${description}`,
        );
      }
      const matches = (await discoverRaw(workspace)).filter(
        ({ metadata }) => metadata.name === "native-path-example",
      );
      expect(
        matches.map(({ source, runtimeDiscoverable }) => [source, runtimeDiscoverable]),
      ).toEqual([
        ["project", true],
        ["user", true],
        ["builtin", true],
      ]);
      expect(await getSkillContent("native-path-example", workspace)).toMatchObject({
        ok: true,
        content: { source: "project" },
      });
      expect(await getSkillContent(matches[1]!.skillId, workspace)).toMatchObject({
        ok: true,
        content: { source: "user" },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("validates a directory with a valid skill", async () => {
    const skillDir = join(tempDir, "demo");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      "---\nname: demo\ndescription: Demo skill\n---\n",
      "utf8",
    );
    const validations = await validateDirectory(skillDir);
    expect(validations).toHaveLength(1);
    expect(validations[0]?.valid).toBe(true);
  });

  it("only validates directories within the supplied workspace", async () => {
    const workspace = join(tempDir, "workspace");
    const other = join(tempDir, "other");
    await mkdir(workspace);
    await mkdir(other);
    await writeFile(
      join(other, "SKILL.md"),
      "---\nname: example\ndescription: Example skill\n---\n",
    );
    const validations = await validateDirectory(other, workspace);
    expect(validations).toMatchObject([{ valid: false }]);
  });

  it("validates a directory with no skills", async () => {
    const emptyDir = join(tempDir, "empty");
    await mkdir(emptyDir, { recursive: true });
    const validations = await validateDirectory(emptyDir);
    expect(validations).toHaveLength(1);
    expect(validations[0]?.valid).toBe(false);
  });

  it("emits a warning when third_party has no license", async () => {
    const skillDir = join(tempDir, "unlicensed");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      "---\nname: unlicensed\ndescription: test\nthird_party:\n  - kind: service\n    name: Some API\n---\n",
      "utf8",
    );
    const record = await parseSkill(join(skillDir, "SKILL.md"), "project", tempDir);
    expect(record.validation.warnings).toContain("third_party entries do not declare a license");
  });
});
