import { lazy, type ComponentType } from "react";
import type { ParsedTable } from "@/lib/shared";

type TablePreviewComponent = ComponentType<{ table: ParsedTable }>;

let loadedTablePreview: TablePreviewComponent | null = null;
let tablePreviewPromise: Promise<{ default: TablePreviewComponent }> | null = null;

/**
 * Warm the lazy TablePreview chunk in parallel with file fetches and cache the
 * resolved component synchronously so `<TableView>` does not suspend into
 * React 19's 300ms Suspense fallback throttle once the chunk is already ready.
 */
export function preloadTablePreview(): Promise<{ default: TablePreviewComponent }> {
  if (!tablePreviewPromise) {
    tablePreviewPromise = import("./TablePreview")
      .then((module) => {
        loadedTablePreview = module.TablePreview;
        return { default: module.TablePreview };
      })
      .catch((error: unknown) => {
        tablePreviewPromise = null;
        throw error;
      });
  }
  return tablePreviewPromise;
}

export function getLoadedTablePreview(): TablePreviewComponent | null {
  return loadedTablePreview;
}

export const LazyTablePreview = lazy(preloadTablePreview);
