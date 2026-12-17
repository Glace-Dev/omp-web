import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { deriveExecutionProgress } = await jiti.import("../lib/agent-progress.ts");

const panelSource = await readFile(new URL("./ExecutionProgressPanel.tsx", import.meta.url), "utf8");
const shellSource = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const chatSource = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const stylesSource = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");

function user(content, timestamp = 1_000) {
  return { role: "user", content, timestamp };
}

function assistant(content, stopReason = "stop", timestamp = 2_000) {
  return { role: "assistant", content, model: "m", provider: "p", stopReason, timestamp };
}

function call(toolCallId, toolName, input) {
  return { type: "toolCall", toolCallId, toolName, input };
}

function toolResult(toolCallId, toolName, details, isError = false, timestamp = 3_000, text = "ok") {
  return { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], details, isError, timestamp };
}

function todoResult(toolCallId, phases, timestamp = 3_000) {
  return toolResult(toolCallId, "todo", { op: "init", phases, storage: "session" }, false, timestamp);
}

function derive(messages, extra = {}) {
  return deriveExecutionProgress({ messages, agentRunning: false, ...extra });
}

const PHASES_A = [
  { name: "Analysis", tasks: [{ content: "read code", status: "completed" }, { content: "map deps", status: "pending" }] },
];
const PHASES_B = [
  { name: "Analysis", tasks: [{ content: "read code", status: "completed" }, { content: "map deps", status: "completed" }] },
  { name: "Execution", tasks: [{ content: "edit table", status: "in_progress" }] },
];

test("keeps one snapshot per conversation turn, with that turn's final plan", () => {
  // Two requests; the first rewrites its plan twice, the second once.
  const messages = [
    user("first request", 1_000),
    assistant([call("t1", "todo", { op: "init" })], "stop", 2_000),
    todoResult("t1", PHASES_A, 2_100),
    assistant([call("t2", "todo", { op: "append" })], "stop", 2_200),
    todoResult("t2", PHASES_B, 2_300),
    assistant([], "stop", 2_400),
    user("second request", 5_000),
    assistant([call("t3", "todo", { op: "init" })], "stop", 6_000),
    todoResult("t3", PHASES_A, 6_100),
    assistant([], "stop", 6_200),
  ];
  const { turnHistory, phases, todos } = derive(messages);
  assert.equal(turnHistory.length, 2, "one row per turn, not per plan write");
  assert.equal(turnHistory[0].prompt, "second request", "newest turn first");
  assert.equal(turnHistory[1].prompt, "first request");
  // The first turn kept its *final* plan (PHASES_B) and counted its rewrites.
  assert.equal(turnHistory[1].total, 3);
  assert.equal(turnHistory[1].completed, 2);
  assert.equal(turnHistory[1].revisions, 2);
  // The live plan is the current turn's.
  assert.equal(phases.length, 1);
  assert.equal(todos.total, 2);
});

test("anchors each turn to the user message that opened it", () => {
  const messages = [
    user("first", 1_000),
    assistant([call("t1", "todo", { op: "init" })], "stop", 2_000),
    todoResult("t1", PHASES_A, 2_100),
    assistant([], "stop", 2_200),
    user("second", 5_000),
  ];
  const entryIds = ["e-user-1", "e-a1", "e-r1", "e-a2", "e-user-2"];
  const { turnHistory } = derive(messages, { entryIds });
  // Newest first: the click lands on the request, not on a tool message.
  assert.equal(turnHistory[0].entryId, "e-user-2");
  assert.equal(turnHistory[1].entryId, "e-user-1");
  assert.equal(turnHistory[1].total, 2);
});

test("records a turn that never planned anything without inventing one", () => {
  const messages = [
    user("first", 1_000),
    assistant([call("t1", "todo", { op: "init" })], "stop", 2_000),
    todoResult("t1", PHASES_A, 2_100),
    assistant([], "stop", 2_200),
    user("second", 5_000),
    assistant([], "stop", 6_000),
  ];
  const { turnHistory } = derive(messages);
  assert.equal(turnHistory[0].phases, null);
  assert.equal(turnHistory[0].total, 0);
  assert.equal(turnHistory[1].total, 2);
});

test("captures the reason a tool failed, not just the count", () => {
  const messages = [
    user("x"),
    assistant([call("t1", "bash", { command: "npm test" })]),
    toolResult("t1", "bash", undefined, true, 3_000, "Error: 2 tests failed\n  at suite.ts:42"),
  ];
  const { diagnostics } = derive(messages, { entryIds: ["e1", "e2", "e3"] });
  assert.equal(diagnostics.failedToolCalls, 1);
  assert.deepEqual(diagnostics.failures, [{
    toolCallId: "t1",
    toolName: "bash",
    target: "npm test",
    message: "Error: 2 tests failed",
    at: 3_000,
    entryId: "e3",
  }]);
});

test("groups identical calls so a loop names its tool and count", () => {
  const same = { command: "grep -rn foo src" };
  const messages = [
    user("x"),
    assistant([call("t1", "bash", same)]),
    toolResult("t1", "bash", undefined),
    assistant([call("t2", "bash", same)]),
    toolResult("t2", "bash", undefined),
    assistant([call("t3", "bash", same)]),
    toolResult("t3", "bash", undefined),
  ];
  const { diagnostics } = derive(messages, { entryIds: messages.map((_, i) => `e${i}`) });
  assert.equal(diagnostics.repeatedToolCalls, 2);
  assert.equal(diagnostics.loops.length, 1);
  assert.equal(diagnostics.loops[0].count, 3);
  assert.equal(diagnostics.loops[0].toolName, "bash");
  assert.equal(diagnostics.loops[0].target, "grep -rn foo src");
  assert.equal(diagnostics.loops[0].entryId, "e1", "the first occurrence is the anchor");
});

test("says what the silence is about", () => {
  const messages = [
    user("x"),
    assistant([call("t1", "bash", { command: "npm run build" })], "stop", 2_000),
    toolResult("t1", "bash", undefined, false, 2_500),
  ];
  const { diagnostics } = derive(messages, { agentRunning: true });
  assert.deepEqual(diagnostics.lastEvent, {
    kind: "tool", toolName: "bash", target: "npm run build", at: 2_500,
  });
});

test("bounds the retained evidence lists", () => {
  const messages = [user("x")];
  for (let i = 0; i < 20; i += 1) {
    messages.push(assistant([call(`t${i}`, "bash", { command: `cmd${i}` })]));
    messages.push(toolResult(`t${i}`, "bash", undefined, true, 3_000 + i, `fail ${i}`));
  }
  const { diagnostics } = derive(messages, { evidenceLimit: 3 });
  assert.equal(diagnostics.failures.length, 3);
  assert.equal(diagnostics.failedToolCalls, 20, "the total is still complete");
});

test("keeps task detail the model attached to a checklist item", () => {
  const messages = [
    user("x"),
    todoResult("t1", [{
      name: "P",
      tasks: [{ content: "a", status: "pending", details: "waiting on migration", notes: ["see #12", 7] }],
    }]),
  ];
  const task = derive(messages).phases[0].tasks[0];
  assert.equal(task.details, "waiting on migration");
  assert.deepEqual(task.notes, ["see #12"], "non-string notes are dropped");
});

test("turn history is not rendered for a single turn", () => {
  assert.match(panelSource, /progress\.turnHistory\.length > 1/);
});

test("every evidence row can jump to the message it came from", () => {
  assert.match(panelSource, /onClick=\{\(\) => failure\.entryId && onJumpToEntry\?\.\(failure\.entryId\)\}/);
  assert.match(panelSource, /onClick=\{\(\) => loop\.entryId && onJumpToEntry\?\.\(loop\.entryId\)\}/);
  assert.match(panelSource, /onClick=\{\(\) => turn\.entryId && onJumpToEntry\?\.\(turn\.entryId\)\}/);
  // A row whose anchor is not on screen must say so, not silently do nothing.
  assert.match(panelSource, /disabled=\{!canJumpToEntry\?\.\(failure\.entryId\)\}/);
  assert.match(panelSource, /disabled=\{!canJump\}/);
  assert.match(panelSource, /t\("progress\.anchorUnreachable"\)/);
  assert.match(shellSource, /const canJumpToEntry = useCallback/);
  // Messages need the anchor, and ChatWindow owns the scroll: it knows the lazy
  // render window, so only it can wait for the anchor to mount.
  assert.match(chatSource, /data-entry-id=\{entryIds\[idx\]\}/);
  // No highlight box: scrolling to the message is the feedback.
  assert.doesNotMatch(chatSource, /entry-flash/);
  assert.doesNotMatch(stylesSource, /entry-flash/);
  assert.match(chatSource, /setVisibleCount\(Number\.MAX_SAFE_INTEGER\)/);
  assert.match(chatSource, /container\.scrollTop = Math\.max\(0, anchor\.offsetTop - container\.clientHeight \/ 2\)/);
  assert.match(shellSource, /setHighlightEntryId\(entryId\)/);
});

test("renders the plan as an ordered checklist, not just a stage name", () => {
  assert.match(panelSource, /phase\.tasks\.map\(\(task\) =>/);
  assert.match(panelSource, /task\.details/);
  assert.match(stylesSource, /\.progress-task-details/);
});

test("a red signal explains itself through its hint", () => {
  assert.match(panelSource, /const silenceAbout = useMemo/);
  assert.match(panelSource, /hint=\{stalled \? silenceAbout : null\}/);
  assert.match(panelSource, /const loopHint = diagnostics\.loops\[0\]/);
  assert.match(panelSource, /const failureHint = diagnostics\.failures\[0\]/);
});

test("never repeats what the session popover or the composer already provide", () => {
  for (const banned of ["progress.metric.tokens", "progress.metric.turns", "progress-action"]) {
    assert.ok(!panelSource.includes(banned), `panel must not render ${banned}`);
  }
  assert.doesNotMatch(panelSource, /onStop|onSteer/);
});

test("pins the running command outside the scrolling body", () => {
  // A long plan must not scroll the one live fact out of view. The footer must
  // appear after the scrolling body closes, not inside it.
  const bodyStart = panelSource.indexOf('className="progress-overlay-body"');
  const footer = panelSource.indexOf('className="progress-doing"');
  assert.ok(bodyStart > 0 && footer > bodyStart, "footer must follow the body");
  const between = panelSource.slice(bodyStart, footer);
  // The body is a single div; its closing tag must come before the footer.
  const closes = between.match(/^\s*<\/div>/m);
  assert.ok(closes, "the scrolling body must close before the pinned footer");
  assert.match(stylesSource, /\.progress-doing\s*\{[\s\S]*flex-shrink: 0;/);
  assert.match(stylesSource, /\.progress-doing\s*\{[\s\S]*border-top: 1px solid var\(--border\);/);
});

test("each turn can reveal its own checklist", () => {
  // Keeping the snapshot is pointless if the plan cannot be read afterwards.
  assert.match(panelSource, /turn\.phases && turn\.phases\.length > 0/);
  assert.match(panelSource, /t\("progress\.history\.togglePlan"\)/);
  assert.match(panelSource, /turn\.phases\.map\(\(phase\) =>/);
  assert.match(panelSource, /t\("progress\.turn\.noPlan"\)/);
});
