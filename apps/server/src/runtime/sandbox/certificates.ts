import { X509Certificate } from "node:crypto";
import { constants } from "node:fs";
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getCACertificates, rootCertificates } from "node:tls";

const MAX_CA_BYTES = 2 * 1024 * 1024;
const PEM_CERTIFICATE =
  /-----BEGIN CERTIFICATE-----[\r\n]+[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g;

async function readCertificates(source: string): Promise<X509Certificate[]> {
  const handle = await open(source, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_CA_BYTES) throw new Error("Invalid CA bundle file");
    const bytes = Buffer.alloc(MAX_CA_BYTES + 1);
    let bytesRead = 0;
    while (bytesRead < bytes.length) {
      const chunk = await handle.read(bytes, bytesRead, bytes.length - bytesRead);
      if (chunk.bytesRead === 0) break;
      bytesRead += chunk.bytesRead;
    }
    if (bytesRead > MAX_CA_BYTES) throw new Error("CA bundle exceeds the size limit");
    const content = bytes.subarray(0, bytesRead).toString("utf8");
    const certificates = [...content.matchAll(PEM_CERTIFICATE)].map(
      ([pem]) => new X509Certificate(pem),
    );
    const remainder = content
      .replace(PEM_CERTIFICATE, "")
      .replace(/^\s*#.*$/gm, "")
      .trim();
    if (remainder || certificates.length === 0)
      throw new Error("CA bundle must contain PEM certificates");
    return certificates;
  } finally {
    await handle.close();
  }
}

/** Give confined curl/Python the public roots available to the host. */
export async function writeSandboxCaBundle(
  scratch: string,
  sources = process.platform === "linux"
    ? ["/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt"]
    : [],
) {
  const certificates = new Map<string, string>();
  const add = (certificate: X509Certificate) =>
    certificates.set(certificate.fingerprint256, certificate.toString().trim());
  // Node reads platform trust directly, including the macOS keychains. Only
  // Linux needs the extra distro file paths; operator files always use the
  // strict certificate-only parser.
  for (const certificate of [...rootCertificates, ...getCACertificates("system")])
    add(new X509Certificate(certificate));

  // An operator can explicitly opt Sandbox traffic into a deployment CA.
  const extra = process.env.PI_SCIENCE_SANDBOX_CA_FILE;
  for (const source of extra ? [...sources, extra] : sources) {
    try {
      for (const certificate of await readCertificates(source)) add(certificate);
    } catch (error) {
      if (source === extra || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const path = join(scratch, "system-ca.pem");
  await writeFile(path, [...certificates.values()].join("\n") + "\n", { mode: 0o600 });
  return path;
}
