import type { ModelResourceState } from "@pi-science/contracts";
import { withFileWriteLock, writeJsonAtomic } from "../../storage/persistence.js";
import { legacyResourcePath, LegacyModelResourceReader } from "./legacy-resource-reader.js";

/** Test-only declarative helpers for the archived resource format. They only
 *  serialize explicit state; they do not model legacy CRUD or capability
 *  merging. */
export function legacyState(parts: Partial<ModelResourceState> = {}): ModelResourceState {
  return {
    schema_version: 1,
    providers: [],
    models: [],
    endpoints: [],
    bindings: [],
    aliases: {},
    credential_refs: {},
    ...parts,
  };
}

export async function writeLegacyState(state: ModelResourceState): Promise<void> {
  await withFileWriteLock(legacyResourcePath(), () => writeJsonAtomic(legacyResourcePath(), state));
}

export async function updateLegacyState(
  operation: (state: ModelResourceState) => void | Promise<void>,
): Promise<ModelResourceState> {
  return withFileWriteLock(legacyResourcePath(), async () => {
    const state = new LegacyModelResourceReader().readSync();
    await operation(state);
    await writeJsonAtomic(legacyResourcePath(), state);
    return state;
  });
}

export function readLegacyState(): ModelResourceState {
  return new LegacyModelResourceReader().readSync();
}
