import type { LookupAddress, LookupAllOptions } from "node:dns";
import { afterEach, expect, it, vi } from "vitest";
import { publicWebFetch } from "./public-fetch.js";

const { lookup } = vi.hoisted(() => ({
  lookup:
    vi.fn<
      (
        hostname: string,
        options: LookupAllOptions,
        callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
      ) => void
    >(),
}));
vi.mock("node:dns", () => ({ lookup }));
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  "http://127.0.0.1/",
  "http://100.64.0.1/",
  "http://169.254.169.254/",
  "http://[::ffff:10.0.0.1]/",
  "http://[fc00::1]/",
  "http://[fe80::1]/",
])("blocks non-public IP literals before dispatching %s", async (url) => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await expect(publicWebFetch(url)).rejects.toThrow("requires a public destination address");
  expect(fetch).not.toHaveBeenCalled();
});

it("rejects a connection lookup that includes a non-public address", async () => {
  lookup.mockImplementation((_host, _options, callback) => {
    callback(null, [
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.1", family: 4 },
    ]);
  });
  await expect(publicWebFetch("https://mixed.example/")).rejects.toMatchObject({
    cause: { message: "Web fetch requires a public destination address" },
  });
  expect(lookup).toHaveBeenCalledWith(
    "mixed.example",
    expect.objectContaining({ all: true }),
    expect.any(Function),
  );
});
