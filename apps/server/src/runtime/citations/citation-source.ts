import { createHash } from "node:crypto";
import { arxivIdOf, arxivVersionOf } from "@pi-science/contracts";

export interface FullTextRef {
  kind: "doi" | "arxiv";
  id: string;
  requested_id: string;
  requested_version: string | null;
}

/** Identity of one stored read of a source: the source, the version asked for
 *  and the bytes that came back. Re-reading the same bytes answers the same id,
 *  so a citation recorded against it still resolves; a paper that changed
 *  answers a new one, and an old record is then reported as stale instead of
 *  being pointed at text it never saw. */
export function snapshotIdOf(
  snapshot: Pick<FullTextRef, "kind" | "id" | "requested_version"> & {
    content_sha256: string | null;
  },
): string | null {
  if (!snapshot.content_sha256) return null;
  return createHash("sha256")
    .update(
      `${snapshot.kind}\u0000${snapshot.id}\u0000${snapshot.requested_version ?? ""}\u0000${snapshot.content_sha256}`,
    )
    .digest("hex")
    .slice(0, 24);
}

/** A passage's identity inside one snapshot. `index` is the position the
 *  snapshot stored it at, so the pair names one verbatim paragraph and a
 *  re-fetched paper cannot inherit it. */
export function passageIdOf(index: number): string {
  return `p${index}`;
}

/** The source key a citation carries, resolved to the reference a snapshot is
 *  filed under. A DOI is stored in its canonical lowercase form, and an arXiv id
 *  keeps the version the answer cited, so v1 and v2 never share a snapshot. */
export function refFromKey(key: string): FullTextRef | null {
  const at = key.indexOf(":");
  if (at < 0) return null;
  const kind = key.slice(0, at);
  const requestedId = key.slice(at + 1);
  if ((kind !== "doi" && kind !== "arxiv") || !requestedId) return null;
  return kind === "doi"
    ? { kind, id: requestedId.toLowerCase(), requested_id: requestedId, requested_version: null }
    : {
        kind,
        id: arxivIdOf(requestedId),
        requested_id: requestedId,
        requested_version: arxivVersionOf(requestedId),
      };
}

/** A DOI is case-insensitive, so two spellings of one DOI name one source; an
 *  arXiv version suffix stays, because v1 and v2 are different texts. */
export function canonicalSource(key: string): string {
  const ref = refFromKey(key);
  if (!ref) return key.trim();
  return ref.kind === "doi" ? `doi:${ref.id}` : `arxiv:${ref.requested_id}`;
}
