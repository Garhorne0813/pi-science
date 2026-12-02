import { describe, expect, it } from "vitest";
import type { EnvironmentRevision } from "../../../runtime/workspace/workspace-environment.js";
import { SqliteStateStore } from "../state-store.js";
import { EnvironmentRepository } from "./environment-repository.js";

function revision(integritySnapshot: string[]): EnvironmentRevision {
  return {
    environment_id: "env_test",
    revision_id: "rev_test",
    name: "test",
    display_name: "Test",
    language: "python",
    status: "ready",
    prefix: "/tmp/pi-science-environment-repository-test",
    packages: ["python=3.12"],
    platform: "test",
    created_at: new Date().toISOString(),
    integrity_snapshot: integritySnapshot,
  };
}

describe("EnvironmentRepository current environment state", () => {
  it("returns the persisted integrity snapshot for a current revision", async () => {
    const store = new SqliteStateStore({ path: ":memory:" });
    await store.start();
    try {
      const repository = new EnvironmentRepository(store);
      await repository.upsert(revision(["v2:first"]));
      expect(await repository.get(revision([""]).revision_id)).toMatchObject({
        integrity_snapshot: ["v2:first"],
      });
    } finally {
      await store.close();
    }
  });
});
