import { describe, expect, it } from "vitest";
import type { ThreadBlock } from "../../types/thread";
import { extractLatestTodoBatchSnapshot, extractTodoSnapshot, todoViewModel, visibleTasks } from "./todos";

function todoBlock(details: unknown, overrides: Partial<Extract<ThreadBlock, { kind: "tool" }>> = {}): ThreadBlock {
  const block: Extract<ThreadBlock, { kind: "tool" }> = {
    kind: "tool",
    id: `tool-${overrides.callId ?? "c1"}`,
    callId: overrides.callId ?? "c1",
    tool: "todo",
    status: "done",
    details,
    ...overrides,
  };
  return block;
}

const tasksV1 = [
  { id: 1, subject: "Load dataset", status: "completed" },
  { id: 2, subject: "Fit model", status: "in_progress" },
];

const tasksV2 = [
  { id: 1, subject: "Load dataset", status: "completed" },
  { id: 2, subject: "Fit model", status: "completed" },
  { id: 3, subject: "Write report", status: "pending", blockedBy: [2], owner: "me" },
];

describe("extractTodoSnapshot", () => {
  it("merges a compact cancellation into an earlier complete dependency graph", () => {
    const old = { id: 1, subject: "Old", status: "pending", planId: "old" };
    const ordinary = { id: 2, subject: "Ordinary", status: "pending", blockedBy: [1] };
    const active = { id: 3, subject: "Plan", status: "in_progress", planId: "new", description: "Keep details" };
    const blocks = [
      todoBlock({ tasks: [old, ordinary, active], nextId: 4 }),
      todoBlock({ partial: true, planId: "new", nextId: 4, tasks: [{ id: 3, subject: "Plan", status: "skipped", planId: "new", note: "Plan cancelled" }] }, { tool: "propose_plan", callId: "cancel" }),
    ];
    expect(extractTodoSnapshot(blocks)?.tasks).toEqual([old, ordinary, { ...active, status: "skipped", note: "Plan cancelled" }]);
  });
  it("returns null when no todo tool result exists", () => {
    const blocks: ThreadBlock[] = [
      { kind: "user", id: "u1", text: "hello" },
      { kind: "tool", id: "tool-b", callId: "b", tool: "read", status: "done", output: "ok" },
    ];
    expect(extractTodoSnapshot(blocks)).toBeNull();
  });

  it("takes the last snapshot when multiple todo results exist (last-write-wins)", () => {
    const blocks = [
      todoBlock({ tasks: tasksV1, nextId: 3 }, { callId: "c1" }),
      todoBlock({ tasks: tasksV2, nextId: 4 }, { callId: "c2" }),
    ];
    const snapshot = extractTodoSnapshot(blocks);
    expect(snapshot).not.toBeNull();
    expect(snapshot!.nextId).toBe(4);
    expect(snapshot!.tasks).toHaveLength(3);
    expect(snapshot!.tasks[2]).toMatchObject({ subject: "Write report", status: "pending", blockedBy: [2], owner: "me" });
  });

  it("ignores non-todo tool blocks and interleaved blocks in between", () => {
    const blocks: ThreadBlock[] = [
      { kind: "user", id: "u1", text: "go" },
      todoBlock({ tasks: tasksV1, nextId: 3 }, { callId: "c1" }),
      { kind: "tool", id: "tool-r", callId: "r", tool: "read", status: "done", output: "ok" },
      todoBlock({ tasks: tasksV2, nextId: 4 }, { callId: "c2" }),
    ];
    const snapshot = extractTodoSnapshot(blocks);
    expect(snapshot!.tasks).toHaveLength(3);
  });

  it("keeps error results as the latest committed state", () => {
    const blocks = [
      todoBlock({ tasks: tasksV1, nextId: 3 }, { callId: "c1" }),
      todoBlock({ action: "update", params: {}, tasks: tasksV1, nextId: 3, error: "unknown id 99" }, { callId: "c2", status: "error" }),
    ];
    const snapshot = extractTodoSnapshot(blocks);
    expect(snapshot!.tasks).toHaveLength(2);
    expect(snapshot!.tasks[0].subject).toBe("Load dataset");
  });

  it("returns null when details are missing or malformed", () => {
    expect(extractTodoSnapshot([todoBlock(undefined)])).toBeNull();
    expect(extractTodoSnapshot([todoBlock({ tasks: "nope" })])).toBeNull();
    expect(extractTodoSnapshot([todoBlock({})])).toBeNull();
  });
});

describe("visibleTasks", () => {
  it("hides deleted tombstones but keeps the rest", () => {
    const snapshot = {
      nextId: 5,
      tasks: [
        { id: 1, subject: "a", status: "completed" as const },
        { id: 2, subject: "b", status: "deleted" as const },
        { id: 3, subject: "c", status: "pending" as const },
      ],
    };
    expect(visibleTasks(snapshot).map((task) => task.id)).toEqual([1, 3]);
  });
});

describe("extractLatestTodoBatchSnapshot", () => {
  it("shows a cancelled revision as terminal while preserving completed outcomes", () => {
    const original = [
      { id: 1, subject: "Done", status: "completed", planId: "v1" },
      { id: 2, subject: "Active", status: "in_progress", planId: "v1" },
    ];
    const cancelled = [original[0], { ...original[1], status: "skipped", note: "Plan cancelled by user." }];
    const blocks = [
      todoBlock({ action: "create", tasks: original, nextId: 3, planId: "v1" }, { tool: "propose_plan" }),
      todoBlock({ status: "cancelled", action: "update", tasks: cancelled, nextId: 3, planId: "v1" }, { tool: "propose_plan", callId: "v2" }),
    ];
    expect(todoViewModel(blocks)).toMatchObject({ allCompleted: true, activeTask: null, completed: 1, tasks: cancelled });
  });
  it("restores the active plan from a later update alone", () => {
    const older = { id: 1, subject: "Old", status: "pending", planId: "first" };
    const current = { id: 2, subject: "Current", status: "blocked", planId: "second" };
    expect(extractLatestTodoBatchSnapshot([todoBlock({ action: "update", tasks: [older, current], nextId: 3, planId: "second" })])?.tasks).toEqual([current]);
  });
  it("shows the latest approved plan rather than the older imported steps", () => {
    const older = { id: 1, subject: "Original step", status: "pending", planId: "first" };
    const revised = { id: 2, subject: "Revised step", status: "pending", planId: "second" };
    const blocks = [
      todoBlock({ action: "create", tasks: [older], nextId: 2, planId: "first" }, { tool: "propose_plan", callId: "first" }),
      todoBlock({ action: "create", tasks: [older, revised], nextId: 3, planId: "second" }, { tool: "propose_plan", callId: "second" }),
      todoBlock({ action: "update", tasks: [older, { ...revised, status: "blocked", note: "No matched samples" }], nextId: 3 }, { callId: "update" }),
    ];
    expect(todoViewModel(blocks)).toMatchObject({
      researchPlan: true,
      allCompleted: true,
      tasks: [{ id: 2, status: "blocked", note: "No matched samples" }],
    });
  });
  it("keeps consecutive creates in one plan but starts a new batch after the next user turn", () => {
    const firstTask = { id: 1, subject: "Old A", status: "completed" };
    const secondTask = { id: 2, subject: "Old B", status: "completed" };
    const thirdTask = { id: 3, subject: "New A", status: "in_progress" };
    const fourthTask = { id: 4, subject: "New B", status: "pending" };
    const blocks: ThreadBlock[] = [
      { kind: "user", id: "u1", text: "first plan" },
      todoBlock({ action: "create", params: { subject: "Old A" }, tasks: [firstTask], nextId: 2 }, { callId: "c1" }),
      todoBlock({ action: "create", params: { subject: "Old B" }, tasks: [firstTask, secondTask], nextId: 3 }, { callId: "c2" }),
      { kind: "user", id: "u2", text: "second plan" },
      todoBlock({ action: "create", params: { subject: "New A" }, tasks: [firstTask, secondTask, thirdTask], nextId: 4 }, { callId: "c3" }),
      todoBlock({ action: "create", params: { subject: "New B" }, tasks: [firstTask, secondTask, thirdTask, fourthTask], nextId: 5 }, { callId: "c4" }),
    ];

    expect(extractLatestTodoBatchSnapshot(blocks)?.tasks.map((task) => task.id)).toEqual([3, 4]);
    const vm = todoViewModel(blocks);
    expect(vm?.total).toBe(2);
    expect(vm?.activeIndex).toBe(1);
  });

  it("starts a new batch when new tasks follow a completed plan in the same turn", () => {
    const completed = { id: 1, subject: "Old", status: "completed" };
    const current = { id: 2, subject: "New", status: "pending" };
    const blocks = [
      todoBlock({ action: "create", params: { subject: "Old" }, tasks: [{ ...completed, status: "pending" }], nextId: 2 }, { callId: "c1" }),
      todoBlock({ action: "update", params: { id: 1, status: "completed" }, tasks: [completed], nextId: 2 }, { callId: "c2" }),
      todoBlock({ action: "create", params: { subject: "New" }, tasks: [completed, current], nextId: 3 }, { callId: "c3" }),
    ];

    expect(extractLatestTodoBatchSnapshot(blocks)?.tasks.map((task) => task.id)).toEqual([2]);
  });

  it("falls back to the full latest snapshot when create boundaries are unavailable", () => {
    const snapshot = extractLatestTodoBatchSnapshot([
      todoBlock({ action: "update", params: { id: 2 }, tasks: tasksV1, nextId: 3 }),
    ]);
    expect(snapshot?.tasks).toHaveLength(2);
  });
});

describe("todoViewModel", () => {
  it("returns null when the thread has no visible todo tasks", () => {
    expect(todoViewModel([{ kind: "user", id: "u1", text: "hi" }])).toBeNull();
    expect(todoViewModel([todoBlock({ tasks: [{ id: 1, subject: "x", status: "deleted" }], nextId: 2 })])).toBeNull();
  });

  it("computes totals, percent and allCompleted", () => {
    const vm = todoViewModel([
      todoBlock({
        nextId: 4,
        tasks: [
          { id: 1, subject: "Load", status: "completed" },
          { id: 2, subject: "Fit", status: "completed" },
          { id: 3, subject: "Report", status: "pending" },
          { id: 4, subject: "Gone", status: "deleted" },
        ],
      }),
    ]);
    expect(vm).not.toBeNull();
    expect(vm!.total).toBe(3);
    expect(vm!.completed).toBe(2);
    expect(vm!.percent).toBe(67);
    expect(vm!.allCompleted).toBe(false);
    expect(vm!.activeIndex).toBe(3);
  });

  it("prefers in_progress over pending for the active task and uses subject", () => {
    const vm = todoViewModel([todoBlock({
      nextId: 3,
      tasks: [
        { id: 1, subject: "Load", status: "completed" },
        { id: 2, subject: "Fit", status: "pending" },
      ],
    })]);
    expect(vm!.activeTask).toMatchObject({ id: 2, subject: "Fit" });
    expect(vm!.activeIndex).toBe(2);
  });

  it("counts only tasks blocked by unfinished dependencies", () => {
    const vm = todoViewModel([todoBlock({
      nextId: 5,
      tasks: [
        { id: 1, subject: "A", status: "completed" },
        { id: 2, subject: "B", status: "pending", blockedBy: [1] },
        { id: 3, subject: "C", status: "pending", blockedBy: [1, 2] },
        { id: 4, subject: "D", status: "in_progress", blockedBy: [99] },
      ],
    })]);
    // B depends on completed A -> not blocked. C depends on B (pending) -> blocked.
    // D depends on a missing id -> not counted.
    expect(vm!.blockedCount).toBe(1);
  });

  it("reports allCompleted when every visible task is completed", () => {
    const vm = todoViewModel([todoBlock({
      nextId: 3,
      tasks: [
        { id: 1, subject: "A", status: "completed" },
        { id: 2, subject: "B", status: "completed" },
      ],
    })]);
    expect(vm!.allCompleted).toBe(true);
    expect(vm!.percent).toBe(100);
    expect(vm!.activeTask).toBeNull();
    expect(vm!.activeIndex).toBeNull();
  });
});
