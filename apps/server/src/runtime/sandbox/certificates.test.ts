import { X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, rootCertificates } from "node:tls";
import { afterEach, expect, it, vi } from "vitest";
import { writeSandboxCaBundle } from "./certificates.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function scratch() {
  const root = await mkdtemp(join(tmpdir(), "sandbox-ca-"));
  roots.push(root);
  return root;
}

it("supplements an incomplete OS file with bundled and platform trust roots", async () => {
  const root = await scratch(),
    source = join(root, "old-system.pem");
  const original = rootCertificates[0]! + "\n";
  await writeFile(source, original);
  const path = await writeSandboxCaBundle(root, [source]);
  const bundle = await readFile(path, "utf8");
  for (const certificate of [...rootCertificates, ...getCACertificates("system")])
    expect(bundle).toContain(new X509Certificate(certificate).toString().trim());
  expect(await readFile(source, "utf8")).toBe(original);
  if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
});

it("provides bundled trust even when the OS CA files are absent", async () => {
  const root = await scratch();
  const path = await writeSandboxCaBundle(root, [join(root, "missing.pem")]);
  expect(await readFile(path, "utf8")).toContain(
    new X509Certificate(rootCertificates[0]!).toString().trim(),
  );
});

it("fails on an unreadable OS bundle instead of silently replacing its trust policy", async () => {
  const root = await scratch();
  await expect(writeSandboxCaBundle(root, [root])).rejects.toThrow();
});

it("rejects an operator CA file containing non-certificate material independently of system trust", async () => {
  const root = await scratch();
  const source = join(root, "operator.pem");
  await writeFile(source, rootCertificates[0]! + "\nThe operator's deployment metadata\n");
  vi.stubEnv("PI_SCIENCE_SANDBOX_CA_FILE", source);
  try {
    await expect(writeSandboxCaBundle(root, [])).rejects.toThrow("must contain PEM certificates");
    await expect(stat(join(root, "system-ca.pem"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    vi.unstubAllEnvs();
  }
});

it("rejects bundles that contain secret material alongside a certificate", async () => {
  const root = await scratch();
  const source = join(root, "mixed.pem");
  await writeFile(
    source,
    rootCertificates[0]! +
      "\n-----BEGIN PRIVATE KEY-----\nplaceholder\n-----END PRIVATE KEY-----\n",
  );
  await expect(writeSandboxCaBundle(root, [source])).rejects.toThrow(
    "must contain PEM certificates",
  );
  await expect(stat(join(root, "system-ca.pem"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("accepts certificate-only bundles with comments and CRLF line endings", async () => {
  const root = await scratch();
  const source = join(root, "deployment-ca.pem");
  const input = [
    "# Deployment roots",
    rootCertificates[0]!,
    "# Next authority",
    rootCertificates[1]!,
  ]
    .join("\n")
    .replaceAll("\n", "\r\n");
  await writeFile(source, input);
  const output = await readFile(await writeSandboxCaBundle(root, [source]), "utf8");
  expect(output).toContain(new X509Certificate(rootCertificates[0]!).toString().trim());
  expect(output).toContain(new X509Certificate(rootCertificates[1]!).toString().trim());
  expect(output).not.toContain("Deployment roots");
});
