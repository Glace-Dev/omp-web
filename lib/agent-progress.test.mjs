import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const {
  activityKind,
  deriveExecutionProgress,
  describeToolTarget,
  formatElapsed,
  isTodoStatus,
  isTodoToolName,
} = await jiti.import("./agent-progress.ts");

function user(content, timestamp = 1_000) {
  return { role: "user", content, timestamp };
}

function assistant(content, stopReason = "stop") {
  return { role: "assistant", content, model: "m", provider: "p", stopReason };
}

function call(toolCallId, toolName, input) {
  return { type: "toolCall", toolCallId, toolName, input };
}

function toolResult(toolCallId, toolName, details, isError = false, timestamp = 2_000) {
  return { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text: "ok" }], details, isError, timestamp };
}

function todoResult(toolCallId, phases, op = "init") {
  return toolResult(toolCallId, "todo", { op, phases, storage: "session" });
}

function phasesFrom(spec) {
  return spec.map(([name, tasks]) => ({
    name,
    tasks: tasks.map(([content, status]) => ({ content, status })),
  }));
}

function derive(messages, extra = {}) {
  return deriveExecutionProgress({ messages, agentRunning: false, ...extra });
}

test("derives the plan from a todo tool result and counts resolved work", () => {
  const messages = [
    user("build it"),
    assistant([call("t1", "todo", { op: "init" })]),
    todoResult("t1", phasesFrom([
      ["Analysis", [["read code", "completed"], ["map deps", "completed"]]],
      ["Execution", [["edit table", "in_progress"], ["run tests", "pending"]]],
    ])),
  ];
  const progress = derive(messages);
  assert.equal(progress.todos.total, 4);
  assert.equal(progress.todos.completed, 2);
  assert.equal(progress.todos.resolved, 2);
  assert.equal(progress.todos.open, 2);
  assert.equal(progress.todos.inProgress, 1);
  assert.equal(progress.todos.percent, 50);
  assert.deepEqual(progress.todos.currentTask, { content: "edit table", status: "in_progress" });
  assert.equal(progress.todos.currentPhase, "Execution");
  assert.equal(progress.phases.length, 2);
});

test("treats abandoned tasks as resolved so a dropped task cannot stall the bar", () => {
  const messages = [
    user("x"),
    todoResult("t1", phasesFrom([["P", [["a", "completed"], ["b", "abandoned"], ["c", "pending"]]]])),
  ];
  const progress = derive(messages);
  assert.equal(progress.todos.resolved, 2);
  assert.equal(progress.todos.open, 1);
  assert.equal(progress.todos.percent, 67);
});

test("reports no percentage until a plan exists instead of inventing one", () => {
  const messages = [user("do work"), assistant([call("t1", "read", { file_path: "/a.ts" })])];
  const progress = derive(messages);
  assert.equal(progress.todos.percent, null);
  assert.equal(progress.todos.total, 0);
  assert.equal(progress.stage, "idle");
});

test("uses the newest todo snapshot and ignores a later read-only view", () => {
  const messages = [
    user("x"),
    todoResult("t1", phasesFrom([["P", [["a", "pending"]]]])),
    todoResult("t2", phasesFrom([["P", [["a", "completed"], ["b", "pending"]]]])),
    toolResult("t3", "todo", { op: "view", phases: [] }),
  ];
  const progress = derive(messages);
  assert.equal(progress.todos.total, 2);
  assert.equal(progress.todos.completed, 1);
});

test("reads the plan from todo init arguments before the result lands", () => {
  const messages = [
    user("x"),
    assistant([call("t1", "todo", { op: "init", list: [{ phase: "Plan", items: ["one", "two"] }] })]),
  ];
  assert.equal(derive(messages).todos.total, 2);
});

test("marks a live stage by plan state and a finished stage by outcome", () => {
  const plan = [todoResult("t1", phasesFrom([["P", [["a", "completed"], ["b", "pending"]]]]))];
  assert.equal(derive([user("x"), ...plan], { agentRunning: true }).stage, "executing");
  assert.equal(derive([user("x")], { agentRunning: true }).stage, "analyzing");
  assert.equal(derive([user("x"), todoResult("t1", phasesFrom([["P", [["a", "completed"]]]]))], { agentRunning: true }).stage, "finalizing");
  assert.equal(derive([user("x"), ...plan]).stage, "paused");
  assert.equal(derive([user("x"), todoResult("t1", phasesFrom([["P", [["a", "completed"]]]]))]).stage, "completed");
  assert.equal(derive([user("x"), assistant([], "aborted")]).stage, "aborted");
  assert.equal(derive([user("x"), assistant([], "error")]).stage, "failed");
});

test("reports exactly one current action, the newest call", () => {
  const messages = [
    user("x"),
    assistant([call("t1", "read", { file_path: "/a.ts" })]),
    toolResult("t1", "read", undefined),
    assistant([call("t2", "bash", { command: "npm test" })]),
  ];
  const action = derive(messages, { agentRunning: true }).currentAction;
  assert.deepEqual(action, { id: "t2", toolName: "bash", target: "npm test", status: "running" });
});

test("prefers a live runtime tool over the transcript tail", () => {
  const messages = [user("x"), assistant([call("t1", "read", { path: "/a" })])];
  const action = derive(messages, {
    agentRunning: true,
    runningTools: [{ id: "live-1", name: "bash", input: { command: "sleep 5" } }],
  }).currentAction;
  assert.deepEqual(action, { id: "live-1", toolName: "bash", target: "sleep 5", status: "running" });
});

test("surfaces a failed tool call as the current action", () => {
  const messages = [
    user("x"),
    assistant([call("t1", "edit", { path: "/a" })]),
    toolResult("t1", "edit", undefined, true),
  ];
  assert.equal(derive(messages).currentAction.status, "error");
});

test("never reports a settled transcript's missing result as still running", () => {
  const messages = [user("x"), assistant([call("t1", "read", { path: "/a" })])];
  assert.equal(derive(messages, { agentRunning: false }).currentAction.status, "done");
});

test("deduplicates a tool call repeated across streaming and settled messages", () => {
  const messages = [
    user("x"),
    assistant([call("t1", "read", { path: "/a" })]),
    assistant([call("t1", "read", { path: "/a" })]),
  ];
  assert.equal(derive(messages).currentAction.id, "t1");
});

test("counts only active subagents", () => {
  const progress = derive([user("x")], {
    agentRunning: true,
    subagents: [{ status: "running" }, { status: "pending" }, { status: "completed" }, { status: "failed" }],
  });
  assert.equal(progress.runningSubagents, 2);
});

test("formats elapsed time compactly", () => {
  assert.equal(formatElapsed(null), null);
  assert.equal(formatElapsed(7_400), "7s");
  assert.equal(formatElapsed(222_000), "3:42");
  assert.equal(formatElapsed(3_720_000), "1h 02m");
});

test("classifies tool names for activity verbs", () => {
  assert.equal(activityKind("read"), "read");
  assert.equal(activityKind("write_file"), "write");
  assert.equal(activityKind("fs.edit"), "edit");
  assert.equal(activityKind("str_replace_editor"), "edit");
  assert.equal(activityKind("bash"), "bash");
  assert.equal(activityKind("grep"), "search");
  assert.equal(activityKind("task"), "delegate");
  assert.equal(activityKind("todo"), "plan");
  assert.equal(activityKind("mcp__weird"), "other");
});

test("recognizes todo tool names in namespaced and prefixed forms", () => {
  assert.equal(isTodoToolName("todo"), true);
  assert.equal(isTodoToolName("session.todo"), true);
  assert.equal(isTodoToolName("manage_todo"), true);
  assert.equal(isTodoToolName("todos"), false);
  assert.equal(isTodoToolName(undefined), false);
  assert.equal(isTodoStatus("in_progress"), true);
  assert.equal(isTodoStatus("done"), false);
});

test("describes the most identifying argument per tool", () => {
  assert.equal(describeToolTarget("bash", { command: "ls -la" }), "ls -la");
  assert.equal(describeToolTarget("grep", { pattern: "foo", path: "src" }), "foo in src");
  assert.equal(describeToolTarget("edit", { path: " C:\\a\\b.ts " }), "C:\\a\\b.ts");
  assert.equal(describeToolTarget("task", { description: "audit auth" }), "audit auth");
  assert.equal(describeToolTarget("glob", { pattern: "**/*.ts" }), "**/*.ts");
  assert.equal(describeToolTarget("weird", {}), null);
  assert.equal(describeToolTarget("bash", { command: "x".repeat(300) }).length, 96);
});

test("ignores malformed phase payloads instead of throwing", () => {
  const messages = [
    user("x"),
    toolResult("t1", "todo", { op: "init", phases: [{ name: 1, tasks: "nope" }, { name: "P", tasks: [{ content: "a", status: "bogus" }] }] }),
  ];
  const progress = derive(messages);
  assert.equal(progress.todos.total, 0);
  assert.deepEqual(progress.phases, []);
});

test("keeps a blocker note on blocked tasks", () => {
  const messages = [
    user("x"),
    toolResult("t1", "todo", {
      op: "block",
      phases: [{ name: "P", tasks: [{ content: "deploy", status: "blocked", blocker: "waiting on CI" }] }],
    }),
  ];
  const progress = derive(messages);
  assert.equal(progress.todos.blocked, 1);
  assert.equal(progress.phases[0].tasks[0].blocker, "waiting on CI");
  assert.equal(progress.todos.currentTask?.content, "deploy");
});

test("falls back to the runtime plan when compaction dropped the todo result", () => {
  const messages = [user("x"), assistant([], "stop")];
  const progress = derive(messages, {
    runtimeTodoPhases: [{ name: "P", tasks: [{ content: "a", status: "completed" }, { content: "b", status: "pending" }] }],
  });
  assert.equal(progress.todos.total, 2);
  assert.equal(progress.todos.percent, 50);
  assert.equal(progress.stage, "paused");
});

test("prefers the transcript plan over a stale runtime snapshot", () => {
  const messages = [
    user("x"),
    todoResult("t1", phasesFrom([["P", [["a", "completed"], ["b", "completed"]]]])),
  ];
  const progress = derive(messages, {
    runtimeTodoPhases: [{ name: "P", tasks: [{ content: "a", status: "pending" }] }],
  });
  assert.equal(progress.todos.total, 2);
  assert.equal(progress.todos.percent, 100);
  assert.equal(progress.stage, "completed");
});

test("shows a running tool the runtime reported before its call block arrives", () => {
  const progress = derive([user("x")], {
    agentRunning: true,
    runningTools: [{ id: "live-1", name: "bash", input: { command: "npm test" } }],
  });
  assert.equal(progress.currentAction.id, "live-1");
  assert.equal(progress.currentAction.status, "running");
});

test("does not report a finished earlier plan as this request's completion", () => {
  // Previous request finished its plan; a new request has started.
  const messages = [
    user("first request", 1_000),
    todoResult("t1", phasesFrom([["P", [["a", "completed"], ["b", "completed"]]]])),
    assistant([], "stop"),
    user("second request", 5_000),
  ];
  const progress = derive(messages, { agentRunning: true });
  // The live plan follows the *current* turn, which has not planned yet. The
  // earlier turn keeps its own snapshot in the history instead.
  assert.equal(progress.todos.total, 0, "no plan belongs to this request yet");
  assert.equal(progress.todos.percent, null);
  assert.equal(progress.stage, "analyzing");
  assert.equal(progress.planCarriedOver, true);
  assert.equal(progress.turnHistory[1].total, 2, "the earlier turn keeps its plan");
});

test("reports this request's own plan normally", () => {
  const messages = [
    user("first request", 1_000),
    todoResult("t1", phasesFrom([["P", [["a", "completed"]]]])),
    assistant([], "stop"),
    user("second request", 5_000),
    assistant([call("t2", "todo", { op: "init" })]),
    toolResult("t2", "todo", { op: "init", phases: phasesFrom([["P", [["x", "completed"], ["y", "pending"]]]]) }, false, 6_000),
  ];
  const progress = derive(messages, { agentRunning: true });
  assert.equal(progress.todos.percent, 50);
  assert.equal(progress.stage, "executing");
});

test("a settled session still reports its finished plan", () => {
  const messages = [
    user("only request", 1_000),
    todoResult("t1", phasesFrom([["P", [["a", "completed"], ["b", "completed"]]]])),
    assistant([], "stop"),
  ];
  const progress = derive(messages);
  assert.equal(progress.todos.percent, 100);
  assert.equal(progress.stage, "completed");
});

test("flags the plan as carried over only while a request outlives its plan", () => {
  const messages = [
    user("first request", 1_000),
    todoResult("t1", phasesFrom([["P", [["a", "completed"]]]])),
    assistant([], "stop"),
    user("second request", 5_000),
  ];
  assert.equal(derive(messages, { agentRunning: true }).planCarriedOver, true);

  const ownPlan = [
    user("only request", 1_000),
    todoResult("t1", phasesFrom([["P", [["a", "pending"]]]])),
  ];
  assert.equal(derive(ownPlan, { agentRunning: true }).planCarriedOver, false);
});

test("counts turns, tools, failures and exact repeats for the dashboard", () => {
  const messages = [
    user("x"),
    assistant([call("t1", "read", { path: "/a" })]),
    toolResult("t1", "read", undefined),
    assistant([call("t2", "read", { path: "/a" })]),          // identical → repeat
    toolResult("t2", "read", undefined, true),                 // failed
    assistant([call("t3", "read", { path: "/b" })]),
    toolResult("t3", "read", undefined),
    assistant([], "stop"),
  ];
  const { diagnostics } = derive(messages);
  assert.equal(diagnostics.failedToolCalls, 1);
  assert.equal(diagnostics.repeatedToolCalls, 1);
  assert.equal(diagnostics.loopCount, 1, "repeats plus retries");
});

test("adds omp's own retry attempts to the loop count", () => {
  const messages = [user("x"), assistant([call("t1", "bash", { command: "ls" })]), toolResult("t1", "bash", undefined)];
  const { diagnostics } = derive(messages, { retryAttempts: 3 });
  assert.equal(diagnostics.retryAttempts, 3);
  assert.equal(diagnostics.loopCount, 3);
});

test("does not collect token or cost statistics (the session popover owns them)", () => {
  const withUsage = {
    role: "assistant", content: [], model: "m", provider: "p", stopReason: "stop",
    usage: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 } },
  };
  const { diagnostics } = derive([user("x"), withUsage]);
  assert.equal("tokens" in diagnostics, false);
  assert.equal("costUsd" in diagnostics, false);
  assert.equal("turns" in diagnostics, false);
});

test("exposes the newest sign of work as a timestamp, not a frozen age", () => {
  const messages = [
    user("x", 1_000),
    assistant([call("t1", "read", { path: "/a" })]),
    toolResult("t1", "read", undefined, false, 7_000),
  ];
  assert.equal(derive(messages, { agentRunning: true }).diagnostics.lastSignAt, 7_000);
  // Idle runs have no clock to compare against.
  assert.equal(derive(messages, { agentRunning: false }).diagnostics.lastSignAt, null);
});

test("reports zero loops when every action is unique", () => {
  const messages = [
    user("x"),
    assistant([call("t1", "read", { path: "/a" }), call("t2", "read", { path: "/b" })]),
  ];
  assert.equal(derive(messages).diagnostics.loopCount, 0);
});

test("prefers the live runtime clock over lagging transcript timestamps", () => {
  const messages = [
    user("x", 1_000),
    assistant([call("t1", "read", { path: "/a" })]),
    toolResult("t1", "read", undefined, false, 2_000),
  ];
  // A streaming response has no new completed message yet, so the recorded
  // timestamp is stale; the caller's observed clock must win.
  assert.equal(derive(messages, { agentRunning: true, lastSignAt: 99_000 }).diagnostics.lastSignAt, 99_000);
  assert.equal(derive(messages, { agentRunning: true }).diagnostics.lastSignAt, 2_000);
});
