import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUiStore } from "../../lib/ui";
import { AstryxLocaleBridge, ZH_CATALOG_MAX_ATTEMPTS, createZhCatalogLoader } from "./AstryxAppProviders";

describe("createZhCatalogLoader", () => {
  it("clears the pending promise after a failure so a later call retries", async () => {
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce({ greeting: "你好" });
    const loader = createZhCatalogLoader(load);

    await expect(loader.load()).rejects.toThrow("boom");
    await expect(loader.load()).resolves.toEqual({ greeting: "你好" });
    expect(load).toHaveBeenCalledTimes(2);
    expect(loader.getCached()).toEqual({ greeting: "你好" });
  });

  it("shares one in-flight request and caches the resolved catalog", async () => {
    let resolveCatalog: ((catalog: Record<string, string>) => void) | undefined;
    const load = vi.fn(
      () =>
        new Promise<Record<string, string>>((resolve) => {
          resolveCatalog = resolve;
        }),
    );
    const loader = createZhCatalogLoader(load);

    const first = loader.load();
    const second = loader.load();
    expect(load).toHaveBeenCalledTimes(1);

    resolveCatalog?.({ greeting: "你好" });
    await expect(first).resolves.toEqual({ greeting: "你好" });
    await expect(second).resolves.toEqual({ greeting: "你好" });
    await expect(loader.load()).resolves.toEqual({ greeting: "你好" });
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe("AstryxLocaleBridge", () => {
  beforeEach(() => {
    useUiStore.setState({ locale: "zh-Hans" });
  });

  afterEach(() => {
    cleanup();
    useUiStore.setState({ locale: "en" });
  });

  it("stops retrying a failing catalog after the attempt cap", async () => {
    const onCatalogError = vi.fn();
    const loadCatalog = vi.fn(async () => {
      throw new Error("catalog unavailable");
    });

    render(
      <AstryxLocaleBridge loadCatalog={loadCatalog} onCatalogError={onCatalogError}>
        <div>child</div>
      </AstryxLocaleBridge>,
    );

    await waitFor(() => expect(onCatalogError).toHaveBeenCalledTimes(ZH_CATALOG_MAX_ATTEMPTS));
    expect(loadCatalog).toHaveBeenCalledTimes(ZH_CATALOG_MAX_ATTEMPTS);

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(loadCatalog).toHaveBeenCalledTimes(ZH_CATALOG_MAX_ATTEMPTS);
    expect(onCatalogError).toHaveBeenLastCalledWith(expect.objectContaining({ message: "catalog unavailable" }));
  });

  it("recovers when a bounded retry succeeds", async () => {
    const onCatalogError = vi.fn();
    let attempts = 0;
    const loadCatalog = vi.fn(async () => {
      attempts += 1;
      if (attempts < ZH_CATALOG_MAX_ATTEMPTS) throw new Error(`attempt ${attempts}`);
      return { greeting: "你好" };
    });

    render(
      <AstryxLocaleBridge loadCatalog={loadCatalog} onCatalogError={onCatalogError}>
        <div>child</div>
      </AstryxLocaleBridge>,
    );

    await waitFor(() => expect(loadCatalog).toHaveBeenCalledTimes(ZH_CATALOG_MAX_ATTEMPTS));
    expect(onCatalogError).toHaveBeenCalledTimes(ZH_CATALOG_MAX_ATTEMPTS - 1);
  });
});
