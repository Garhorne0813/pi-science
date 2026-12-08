import {
  cp,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import JSZip from "jszip";
import { discover } from "./skill-catalog.js";
import {
  createProjectSkill,
  deleteProjectSkill,
  importSkillBundle,
  normalizeZipPath,
  parseGithubRepo,
  previewSkillUpload,
  projectSkillDir,
  updateProjectSkill,
} from "./project-skill-service.js";

const cleanups: string[] = [];

beforeEach(async () => {
  cleanups.push(await mkdtemp(join(tmpdir(), "pi-project-skill-")));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(cleanups.splice(0).map((path) => rm(path, { recursive: true, force: true })));
}, 30_000);

function cwd(): string {
  return cleanups[0]!;
}

describe("project skill service", () => {
  it("creates a project-scoped skill and makes it discoverable", async () => {
    const skill = await createProjectSkill(cwd(), "my-skill", {
      name: "my-skill",
      description: "Run a reproducible workflow",
      body: "# Workflow\n\n1. Load data\n2. Plot it",
    });
    expect(skill.source).toBe("project");
    expect(skill.name).toBe("my-skill");
    const content = await readFile(join(projectSkillDir(cwd(), "my-skill"), "SKILL.md"), "utf8");
    expect(content).toContain("name: my-skill");
    expect(content).toContain("description: Run a reproducible workflow");
    const records = await discover(cwd());
    expect(
      records.some((record) => record.metadata.name === "my-skill" && record.source === "project"),
    ).toBe(true);
  });

  it("rejects duplicate project skills", async () => {
    await createProjectSkill(cwd(), "dup-skill", {
      name: "dup-skill",
      description: "first",
      body: "one",
    });
    await expect(
      createProjectSkill(cwd(), "dup-skill", {
        name: "dup-skill",
        description: "second",
        body: "two",
      }),
    ).rejects.toThrow(/already exists/i);
  });

  it("archives an unchanged legacy mirror when installing a project override", async () => {
    const builtin = join(cwd(), "packaged");
    const upstream = join(builtin, "override");
    const markdown =
      "---\nname: override\ndescription: Built-in example\nlicense: MIT\n---\nOriginal body.";
    await mkdir(upstream, { recursive: true });
    await writeFile(join(upstream, "SKILL.md"), markdown);
    vi.stubEnv("PI_SCIENCE_SKILLS_DIR", builtin);
    const legacy = projectSkillDir(cwd(), "override");
    await cp(upstream, legacy, { recursive: true });

    const skill = await createProjectSkill(cwd(), "override", {
      name: "override",
      description: "Project override",
      body: "New body",
    });
    expect(skill).toMatchObject({ source: "project", description: "Project override" });
    expect(
      (await discover(cwd())).find((record) => record.metadata.name === "override")?.source,
    ).toBe("project");
    const root = join(cwd(), ".pi", "skills");
    const saved = (await readdir(root)).find((name) => name.startsWith(".legacy-"))!;
    expect(await readFile(join(root, saved, "override", "SKILL.md"), "utf8")).toBe(markdown);
  });

  it("commits only one concurrent install and keeps the existing directory on collision", async () => {
    const payload = { name: "unique", description: "Concurrent fixture", body: "Fixture body" };
    const results = await Promise.allSettled([
      createProjectSkill(cwd(), "unique", payload),
      createProjectSkill(cwd(), "unique", payload),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: expect.objectContaining({ message: expect.stringContaining("already exists") }),
    });
    expect(await readFile(join(projectSkillDir(cwd(), "unique"), "SKILL.md"), "utf8")).toContain(
      "Fixture body",
    );
  });

  it("rejects invalid skill names", async () => {
    await expect(
      createProjectSkill(cwd(), "../escape", { name: "../escape", description: "bad", body: "x" }),
    ).rejects.toThrow(/Skill name must start/i);
    await expect(
      createProjectSkill(cwd(), "UPPER", { name: "UPPER", description: "bad", body: "x" }),
    ).rejects.toThrow(/Skill name must start/i);
  });

  it.skipIf(process.platform === "win32")(
    "rejects symlink escape in project skill dir",
    async () => {
      const outside = join(cwd(), "outside");
      await mkdir(outside);
      await mkdir(join(cwd(), ".pi", "skills"), { recursive: true });
      await symlink(outside, join(cwd(), ".pi", "skills", "evil-link"));
      await expect(
        createProjectSkill(cwd(), "evil-link", {
          name: "evil-link",
          description: "bad",
          body: "x",
        }),
      ).rejects.toThrow(/symlink/i);
    },
  );

  it("rejects invalid frontmatter metadata on create", async () => {
    await expect(
      createProjectSkill(cwd(), "bad-meta", {
        name: "bad-meta",
        description: "x".repeat(5000),
        body: "x",
      }),
    ).rejects.toThrow(/Invalid skill metadata/i);
  });

  it("updates an existing project skill body and metadata", async () => {
    await createProjectSkill(cwd(), "updatable", {
      name: "updatable",
      description: "old description",
      body: "old body",
      version: "0.1.0",
    });
    const updated = await updateProjectSkill(cwd(), "updatable", {
      name: "updatable",
      description: "new description",
      body: "new body",
      version: "0.2.0",
    });
    expect(updated.description).toBe("new description");
    const content = await readFile(join(projectSkillDir(cwd(), "updatable"), "SKILL.md"), "utf8");
    expect(content).toContain("new body");
    expect(content).toContain("version: 0.2.0");
  });

  it("deletes only project skills", async () => {
    await createProjectSkill(cwd(), "delete-me", {
      name: "delete-me",
      description: "temp",
      body: "x",
    });
    const result = await deleteProjectSkill(cwd(), "delete-me");
    expect(result.name).toBe("delete-me");
    await expect(stat(projectSkillDir(cwd(), "delete-me"))).rejects.toThrow();
    await expect(deleteProjectSkill(cwd(), "delete-me")).rejects.toThrow(/not found/i);
  });

  it("previews and imports a single SKILL.md upload", async () => {
    const markdown = `---\nname: md-upload\ndescription: Uploaded markdown skill\n---\n\n# Hi\n`;
    const candidates = await previewSkillUpload("skill.md", Buffer.from(markdown, "utf8"));
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.name).toBe("md-upload");
    const skill = await importSkillBundle(cwd(), "skill.md", Buffer.from(markdown, "utf8"), ".");
    expect(skill.name).toBe("md-upload");
    expect(skill.source).toBe("project");
  });

  it("previews multiple skills in a zip and imports the selected root", async () => {
    const zip = new JSZip();
    zip.file(
      "alpha/SKILL.md",
      "---\nname: alpha-skill\ndescription: Alpha skill\n---\n\n# Alpha\n",
    );
    zip.file("alpha/scripts/run.py", "print('alpha')");
    zip.file("beta/SKILL.md", "---\nname: beta-skill\ndescription: Beta skill\n---\n\n# Beta\n");
    const content = await zip.generateAsync({ type: "nodebuffer" });
    const candidates = await previewSkillUpload("skills.zip", content);
    expect(candidates.map((candidate) => candidate.name).sort()).toEqual([
      "alpha-skill",
      "beta-skill",
    ]);
    const alpha = candidates.find((candidate) => candidate.name === "alpha-skill")!;
    expect(alpha.files.some((file) => file.path === "scripts/run.py")).toBe(true);
    const skill = await importSkillBundle(cwd(), "skills.zip", content, alpha.root_path);
    expect(skill.name).toBe("alpha-skill");
    const helper = await readFile(
      join(projectSkillDir(cwd(), "alpha-skill"), "scripts", "run.py"),
      "utf8",
    );
    expect(helper).toBe("print('alpha')");
  });

  it("rejects an oversized markdown entry while reading a compressed upload", async () => {
    const zip = new JSZip();
    zip.file(
      "large/SKILL.md",
      "---\nname: large\ndescription: Fixture\n---\n" + "x".repeat(2 * 1024 * 1024),
    );
    const content = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    await expect(previewSkillUpload("skills.zip", content)).rejects.toThrow(/too large/i);
  });

  it("rejects zip-slip paths", () => {
    expect(() => normalizeZipPath("../evil/SKILL.md")).toThrow(/Unsafe path/i);
    expect(() => normalizeZipPath("a/../../evil")).toThrow(/Unsafe path/i);
    expect(() => normalizeZipPath("C:/evil/SKILL.md")).toThrow(/Unsafe path/i);
    expect(normalizeZipPath("alpha/")).toBe("alpha");
    expect(normalizeZipPath("alpha/SKILL.md")).toBe("alpha/SKILL.md");
  });

  it("parses GitHub repository shorthand and URLs", async () => {
    await expect(parseGithubRepo("owner/repo")).resolves.toEqual({
      owner: "owner",
      repo: "repo",
      ref: null,
    });
    await expect(parseGithubRepo("owner/repo@main")).resolves.toEqual({
      owner: "owner",
      repo: "repo",
      ref: "main",
    });
    await expect(parseGithubRepo("https://github.com/owner/repo/tree/dev/path")).resolves.toEqual({
      owner: "owner",
      repo: "repo",
      ref: "dev",
    });
    await expect(parseGithubRepo("not-a-repo")).rejects.toThrow(/Expected owner\/repo/i);
  });
});
it("preserves skill-local roles and references on import/update and removes the whole tree on uninstall", async () => {
  const zip = new JSZip();
  zip.file(
    "bundle/SKILL.md",
    "---\nname: imported-research\ndescription: Imported research\nlicense: Apache-2.0\n---\nResearch protocol",
  );
  zip.file(
    "bundle/agents/researcher.md",
    "---\nname: researcher\ntools: [read]\n---\nBounded analysis",
  );
  zip.file("bundle/references/evaluation-design.md", "Task-specific evaluation");
  const bytes = await zip.generateAsync({ type: "nodebuffer" });
  const skill = await importSkillBundle(cwd(), "research.zip", bytes, "bundle");
  const { resolveAgentDefinition } = await import("../runtime/agent/agent-definitions.js");
  expect(await resolveAgentDefinition(cwd(), "imported-research/researcher")).toMatchObject({
    prompt: "Bounded analysis",
  });
  await updateProjectSkill(cwd(), skill.skill_id, {
    name: "imported-research",
    description: "Updated",
    body: "New protocol",
  });
  expect(
    await readFile(
      join(cwd(), ".pi/skills/imported-research/references/evaluation-design.md"),
      "utf8",
    ),
  ).toBe("Task-specific evaluation");
  expect(await resolveAgentDefinition(cwd(), "imported-research/researcher")).toMatchObject({
    prompt: "Bounded analysis",
  });
  await deleteProjectSkill(cwd(), skill.skill_id);
  await expect(stat(join(cwd(), ".pi/skills/imported-research"))).rejects.toThrow();
  await expect(resolveAgentDefinition(cwd(), "imported-research/researcher")).rejects.toThrow(
    "disabled",
  );
});
