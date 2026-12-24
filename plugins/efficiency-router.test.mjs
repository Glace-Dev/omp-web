import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { default: efficiencyRouter } = await jiti.import("./efficiency-router.ts");

function createHarness() {
  const handlers = new Map();
  const commands = new Map();
  const state = { thinkingLevel: undefined, sent: [], aborts: 0, statuses: new Map(), notices: [] };
  const ctx = {
    ui: {
      setStatus(key, text) {
        if (text === undefined) state.statuses.delete(key);
        else state.statuses.set(key, text);
      },
      notify(message, level) { state.notices.push({ message, level }); },
    },
    abort() { state.aborts += 1; },
  };
  const pi = {
    registerCommand(name, command) { commands.set(name, command); },
    on(name, handler) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
    setThinkingLevel(level) { state.thinkingLevel = level; },
    sendUserMessage(message) { state.sent.push(message); },
  };
  efficiencyRouter(pi);
  const emit = (name, event, context = ctx) => {
    const results = (handlers.get(name) ?? []).map((handler) => handler(event, context));
    return name === "before_agent_start" ? results.at(-1) : results.at(-1);
  };
  return { commands, state, ctx, emit };
}

const start = (h, prompt) => h.emit("before_agent_start", { prompt, systemPrompt: ["HOST"] }, h.ctx);
const thinking = (h, text) => h.emit("message_update", {
  message: { role: "assistant" },
  assistantMessageEvent: { type: "thinking_delta", delta: text },
}, h.ctx);
const bash = (h, command) => h.emit("tool_call", { toolName: "bash", input: { command } }, h.ctx);

test("auto mode keeps long tasks running and preserves the host prompt", () => {
  const h = createHarness();
  const result = start(h, "解释这个模块的工作方式");
  assert.equal(result.systemPrompt[0], "HOST");
  assert.match(result.systemPrompt.at(-1), /Do not restart a settled decision/);
  thinking(h, "x".repeat(20_000));
  assert.equal(h.state.aborts, 0);
});

test("deep mode is never stopped by the fast-mode thinking watchdog", () => {
  const h = createHarness();
  start(h, "重构这个模块");
  assert.equal(h.state.thinkingLevel, "high");
  thinking(h, "x".repeat(20_000));
  assert.equal(h.state.aborts, 0);
});

test("fast mode aborts a visible thinking loop and leaves the reason visible", () => {
  const h = createHarness();
  start(h, "这个函数在哪？");
  assert.equal(h.state.thinkingLevel, "low");
  thinking(h, "x".repeat(2_500));
  assert.equal(h.state.aborts, 1);
  assert.match(h.state.statuses.get("effort-watchdog"), /2500 thinking characters/);
});

test("environment setup is blocked without aborting outside fast mode", () => {
  const h = createHarness();
  start(h, "解释这个模块的工作方式");
  assert.equal(bash(h, "npm install").block, true);
  assert.equal(bash(h, "npm install").block, true);
  assert.equal(h.state.aborts, 0);
});

test("two consecutive blocked calls abort only in fast mode", () => {
  const h = createHarness();
  start(h, "怎么用？");
  bash(h, "npm install");
  bash(h, "npm install");
  assert.equal(h.state.aborts, 1);
  assert.match(h.state.statuses.get("effort-watchdog"), /two tool calls/);
});
