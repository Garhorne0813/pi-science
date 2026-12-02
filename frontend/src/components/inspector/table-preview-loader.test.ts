import { describe, expect, it } from "vitest";
import { getLoadedTablePreview, preloadTablePreview } from "./table-preview-loader";

describe("table-preview-loader", () => {
  it("caches the resolved TablePreview component synchronously after preload", async () => {
    const first = preloadTablePreview();
    const second = preloadTablePreview();
    expect(second).toBe(first);

    const mod = await first;
    expect(typeof mod.default).toBe("function");
    expect(getLoadedTablePreview()).toBe(mod.default);
  });
});
