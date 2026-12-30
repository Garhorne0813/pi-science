/** Region snapshots are uploaded into this workspace directory, and the chat
 *  reference parser only accepts the paths this module can produce. */
import { randomUUID } from "../client/random-id";

export const IMAGE_REGION_DIR = "image-regions";

/** RFC 4122 v4 shape, 8-4-4-4-12 hex. */
const IMAGE_REGION_ID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

/** Uses the shared UUID v4 generator, which relies on getRandomValues and
 *  therefore also works on insecure LAN origins. */
export function imageRegionId(): string {
  return randomUUID();
}

/** Workspace-relative path of a region snapshot. */
export function imageRegionPath(id: string = imageRegionId()): string {
  return `${IMAGE_REGION_DIR}/${id}.png`;
}

/** Whether `path` names a region snapshot this frontend could have uploaded.
 *  Exactly `<dir>/<uuid>.png`: extra segments, relative hops, and absolute
 *  paths are rejected even though the workspace serves them elsewhere. */
export function isImageRegionPath(path: string): boolean {
  const segments = path.split("/");
  if (segments.length !== 2) return false;
  const [directory, file] = segments;
  return (
    directory === IMAGE_REGION_DIR &&
    file.endsWith(".png") &&
    IMAGE_REGION_ID.test(file.slice(0, -".png".length))
  );
}
