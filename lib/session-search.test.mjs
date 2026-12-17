import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { createSearchIndex, searchIndex, syncSearchIndex } = await jiti.import("./session-search.ts");

/**
 * A throwaway session file in omp's JSONL shape. Only `message` entries with a
 * `role: "user"` are searchable; everything else must be ignored.
 */
function writeSession(dir, id, entries) {
  const path = `${dir}/${id}.jsonl`;
  const lines = [
    JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd: "/repo" }),
    JSON.stringify({ type: "model_change", id: "m0", parentId: null, model: "m", role: "default" }),
    ...entries.map((entry) => JSON.stringify(entry)),
  ];
  require("node:fs").writeFileSync(path, `${lines.join("\n")}\n`);
  return path;
}

const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

function userEntry(id, text, timestamp = 1_000) {
  return { type: "message", id, parentId: "m0", timestamp: new Date(timestamp).toISOString(), message: { role: "user", content: text } };
}

function assistantEntry(id, text, timestamp = 1_100) {
  return { type: "message", id, parentId: "m0", timestamp: new Date(timestamp).toISOString(), message: { role: "assistant", content: [{ type: "text", text }] } };
}

function session(id, path, name = "") {
  return { id, path, cwd: "/repo", name, created: "", modified: "", messageCount: 1, firstMessage: "" };
}

const dir = mkdtempSync(join(tmpdir(), "omp-search-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));

test("indexes user messages only, never assistant output", () => {
  const path = writeSession(dir, "s1", [
    userEntry("u1", "帮我修复登录超时"),
    assistantEntry("a1", "登录超时是因为 token 过期"),
  ]);
  const index = createSearchIndex();
  syncSearchIndex(index, [session("s1", path, "登录修复")]);

  const userHits = searchIndex(index, "登录超时");
  assert.equal(userHits.length, 1, "the assistant echo must not be indexed");
  assert.equal(userHits[0].entryId, "u1");
  assert.equal(userHits[0].sessionName, "登录修复");

  // A phrase that only the assistant said must not hit.
  assert.deepEqual(searchIndex(index, "token 过期"), []);
});

test("returns the transcript entry id so the client can jump to it", () => {
  const path = writeSession(dir, "s2", [userEntry("u-abc", "优化表格性能")]);
  const index = createSearchIndex();
  syncSearchIndex(index, [session("s2", path)]);
  assert.equal(searchIndex(index, "表格")[0].entryId, "u-abc");
});

test("anchors the highlight to the matched span", () => {
  const path = writeSession(dir, "s3", [userEntry("u1", "请在 monalisa 项目里修复级联选择")]);
  const index = createSearchIndex();
  syncSearchIndex(index, [session("s3", path)]);
  const [hit] = searchIndex(index, "级联");
  assert.equal(hit.text.slice(hit.highlights[0].start, hit.highlights[0].end), "级联");
});

test("matches a subsequence across the message, as fuzzy search should", () => {
  const path = writeSession(dir, "s4", [userEntry("u1", "TodoList 组件需要虚拟滚动")]);
  const index = createSearchIndex();
  syncSearchIndex(index, [session("s4", path)]);
  const hits = searchIndex(index, "tdlst");
  assert.equal(hits.length, 1);
  // A non-contiguous match has no single span to emphasise.
  assert.deepEqual(hits[0].highlights, []);
});

test("ranks an exact substring above a scattered subsequence", () => {
  const exact = writeSession(dir, "s5", [userEntry("u1", "搜索框需要联想")]);
  const fuzzy = writeSession(dir, "s6", [userEntry("u2", "搜一下 索引 框")]);
  const index = createSearchIndex();
  syncSearchIndex(index, [session("s5", exact), session("s6", fuzzy)]);
  const hits = searchIndex(index, "索框");
  assert.equal(hits[0].sessionId, "s5", "the contiguous match wins");
});

test("re-reads a file only when it changed", () => {
  const path = writeSession(dir, "s7", [userEntry("u1", "第一次提问")]);
  const index = createSearchIndex();
  syncSearchIndex(index, [session("s7", path)]);
  assert.equal(searchIndex(index, "第一次").length, 1);

  // Same mtime+size means the cached entry is trusted.
  const cached = index.byPath.get(path);
  index.byPath.set(path, { ...cached, messages: [] });
  syncSearchIndex(index, [session("s7", path)]);
  assert.deepEqual(searchIndex(index, "第一次"), [], "an unchanged file is not re-read");

  // A real change is picked up.
  writeSession(dir, "s7", [userEntry("u1", "第一次提问"), userEntry("u2", "第二次提问")]);
  syncSearchIndex(index, [session("s7", path)]);
  assert.equal(searchIndex(index, "第二次").length, 1);
});

test("ignores whitespace-only and empty queries", () => {
  const index = createSearchIndex();
  assert.deepEqual(searchIndex(index, ""), []);
  assert.deepEqual(searchIndex(index, "   "), []);
});

test("collapses multiline requests into one searchable line", () => {
  const path = writeSession(dir, "s8", [userEntry("u1", "第一行\n\n  第二行   内容")]);
  const index = createSearchIndex();
  syncSearchIndex(index, [session("s8", path)]);
  assert.equal(searchIndex(index, "第二行")[0].text, "第一行 第二行 内容");
});

test("reads text blocks from structured user content", () => {
  const path = writeSession(dir, "s9", [{
    type: "message", id: "u1", parentId: "m0",
    message: { role: "user", content: [{ type: "text", text: "结构化内容搜索" }, { type: "image", data: "x" }] },
  }]);
  const index = createSearchIndex();
  syncSearchIndex(index, [session("s9", path)]);
  assert.equal(searchIndex(index, "结构化")[0].text, "结构化内容搜索");
});
