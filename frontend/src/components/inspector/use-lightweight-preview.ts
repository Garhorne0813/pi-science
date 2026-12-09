import { useMediaQuery } from "@astryxdesign/core/hooks";

// Primary input capabilities stay the same when a phone rotates. A narrow
// desktop window and a touch-capable laptop with a mouse keep desktop viewers.
export const LIGHTWEIGHT_PREVIEW_QUERY = "(hover: none) and (pointer: coarse)";

export function useLightweightPreview() {
  return useMediaQuery(LIGHTWEIGHT_PREVIEW_QUERY);
}
