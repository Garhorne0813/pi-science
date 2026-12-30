/** Bound the JSON cost of paths forwarded to the model. Paths in the execution
 * record are kept in full, including characters that expand when JSON escaped. */
export function previewWorkspaceChanges(value: unknown, offset = 0, explicitPage = false) {
  if (!Array.isArray(value)) return {};
  const paths = value.filter((path): path is string => typeof path === "string");
  const preview: string[] = [];
  const maxBytes = explicitPage ? 32 * 1024 : 2 * 1024;
  let pathTruncated = false;
  let bytes = 2; // Array brackets
  for (const path of paths.slice(offset, offset + 16)) {
    const cost = Buffer.byteLength(JSON.stringify(path)) + (preview.length ? 1 : 0);
    if (bytes + cost > maxBytes) {
      if (explicitPage && preview.length === 0) {
        preview.push(`${path.slice(0, 4096)}…`);
        pathTruncated = true;
      }
      break;
    }
    bytes += cost;
    preview.push(path);
  }
  const next = offset + preview.length;
  return {
    workspace_changes_observed: preview,
    workspace_changes_total: paths.length,
    workspace_changes_truncated: pathTruncated || offset > 0 || next < paths.length,
    ...(pathTruncated ? { workspace_changes_path_truncated: true } : {}),
    ...(next < paths.length ? { workspace_changes_next_offset: next } : {}),
  };
}
