import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SqliteStateStore } from "../storage/sqlite/state-store.js";
import { withApplicationState } from "../storage/application-state-scope.js";
import { SettingsStore } from "../storage/settings-store.js";
import { egressAuditEnabled, recordEgress, recordSanitizedEgress } from "./egress-audit.js";

let home: string;
let store: SqliteStateStore;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pi-egress-audit-"));
  store = new SqliteStateStore({ path: join(home, "state.sqlite"), separateReader: true });
  await store.start();
});

afterEach(async () => {
  await store.close();
  await rm(home, { recursive: true, force: true });
});

const entry = {
  connector_type: "mcp",
  connector_id: "test",
  target_domain: "https://user:pass@EXAMPLE.com:8443/api?q=secret",
  approved: false,
} as const;

describe("egress audit", () => {
  it("stores only normalized metadata and leaves the old log intact", async () => {
    const legacy = join(home, "egress-audit.jsonl");
    await writeFile(legacy, "previous log\n");
    await withApplicationState(store, () =>
      recordEgress({ ...entry, note: "https://example.com?q=secret" }),
    );
    const rows = await store.all("SELECT * FROM egress_audit");
    expect(rows).toEqual([
      {
        id: 1,
        occurred_at: expect.any(Number),
        connector_type: "mcp",
        connector_id: "test",
        project_id: null,
        target_domain: "example.com",
        approved: 0,
        note: null,
      },
    ]);
    expect(await readFile(legacy, "utf8")).toBe("previous log\n");
  });

  it("normalizes unknown hosts and prunes expired audit records", async () => {
    await withApplicationState(store, async () => {
      await recordEgress({ ...entry, ts: 1 });
      await recordEgress({ ...entry, target_domain: "" });
    });
    expect(await store.all("SELECT target_domain FROM egress_audit")).toEqual([
      { target_domain: "unknown" },
    ]);
  });

  it("checks the SQL setting and rejects unredacted Worker input", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await withApplicationState(store, async () => {
        expect(await egressAuditEnabled()).toBe(true);
        await recordSanitizedEgress({ ...entry, ts: Date.now() / 1000 });
        expect(warn).toHaveBeenCalledExactlyOnceWith("[pi-science] egress audit write failed");
        await new SettingsStore().update((config) => {
          config.egress_audit = false;
        });
        expect(await egressAuditEnabled()).toBe(false);
        await recordEgress(entry);
      });
      expect(await store.all("SELECT * FROM egress_audit")).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it("allows requests to continue when audit storage fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await store.run("DROP TABLE egress_audit");
      await withApplicationState(store, () => recordEgress(entry));
      expect(warn).toHaveBeenCalledExactlyOnceWith("[pi-science] egress audit write failed");
    } finally {
      warn.mockRestore();
    }
  });
});
