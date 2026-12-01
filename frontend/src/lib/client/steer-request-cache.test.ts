import { expect, it } from "vitest";
import { clearPendingSteers, clearSteerId, pendingSteerId, reserveSteerId } from "./steer-request-cache";
import { installClientTestEnvironment } from "./test-helpers";

installClientTestEnvironment();

it("recovers a steer identity across a new caller without storing message text", () => {
  expect(reserveSteerId("/workspace", "session", "private draft", "original")).toBe("original");
  sessionStorage.clear();
  expect(pendingSteerId("/workspace", "session", "private draft")).toBe("original");
  expect(reserveSteerId("/workspace", "session", "private draft", "regenerated")).toBe("original");
  const key = localStorage.key(0)!;
  expect(key + localStorage.getItem(key)).not.toContain("private draft");
  clearSteerId("/workspace", "session", "private draft", "original");
  expect(pendingSteerId("/workspace", "session", "private draft")).toBeNull();
});

it("removes recovery IDs for a deleted session or workspace", () => {
  reserveSteerId("/workspace", "one", "message", "first");
  reserveSteerId("/workspace", "two", "message", "second");
  reserveSteerId("/other", "one", "message", "third");
  clearPendingSteers("/workspace", "one");
  expect(pendingSteerId("/workspace", "one", "message")).toBeNull();
  expect(pendingSteerId("/workspace", "two", "message")).toBe("second");
  clearPendingSteers("/workspace");
  expect(pendingSteerId("/workspace", "two", "message")).toBeNull();
  expect(pendingSteerId("/other", "one", "message")).toBe("third");
});
