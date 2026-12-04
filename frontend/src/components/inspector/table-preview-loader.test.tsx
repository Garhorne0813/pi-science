import { act, cleanup, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "../../i18n";
import { FeedbackContext } from "../feedback/feedback-context";
import type { FilePreviewInspector as FilePreviewInspectorT } from "../../types/thread";

afterEach(() => {
  cleanup();
  vi.resetModules();
  vi.doUnmock("./TablePreview");
});

describe("table-preview-loader", () => {
  it("caches the resolved TablePreview component synchronously after preload", async () => {
    const { getLoadedTablePreview, preloadTablePreview } = await import("./table-preview-loader");
    const first = preloadTablePreview();
    const second = preloadTablePreview();
    expect(second).toBe(first);

    const mod = await first;
    expect(typeof mod.default).toBe("function");
    expect(getLoadedTablePreview()).toBe(mod.default);
  });

  it("does not remount TablePreview on parent re-renders after a cold Suspense mount (P1)", async () => {
    await i18n.changeLanguage("en");
    vi.resetModules();

    let releaseChunk!: () => void;
    const chunkGate = new Promise<void>((resolve) => {
      releaseChunk = resolve;
    });
    let mountCount = 0;

    vi.doMock("./TablePreview", async () => {
      await chunkGate;
      return {
        TablePreview: function MockTablePreview() {
          useEffect(() => {
            mountCount += 1;
          }, []);
          return <div data-testid="table-preview-instance">loaded table</div>;
        },
      };
    });

    const { FilePreviewInspector } = await import("./FilePreviewInspector");
    const data: FilePreviewInspectorT = {
      variant: "file",
      path: "results.csv",
      filename: "results.csv",
      root: "workspace",
      content: "gene,log2fc\nTP53,2.4\n",
    };

    const view = render(
      <FeedbackContext.Provider value={{ toast: vi.fn(), confirm: async () => true }}>
        <FilePreviewInspector data={data} onClose={() => {}} cwd="proj" focused={false} />
      </FeedbackContext.Provider>,
    );

    // TablePreview started loading via LazyTablePreview (not preloaded yet).
    expect(screen.queryByTestId("table-preview-instance")).toBeNull();

    await act(async () => {
      releaseChunk();
      await chunkGate;
    });

    const tableNode = await screen.findByTestId("table-preview-instance");
    expect(mountCount).toBe(1);

    // Trigger a parent re-render now that getLoadedTablePreview() is populated.
    view.rerender(
      <FeedbackContext.Provider value={{ toast: vi.fn(), confirm: async () => true }}>
        <FilePreviewInspector data={data} onClose={() => {}} cwd="proj" focused />
      </FeedbackContext.Provider>,
    );

    expect(screen.getByTestId("table-preview-instance")).toBe(tableNode);
    expect(mountCount).toBe(1);
  });
});
