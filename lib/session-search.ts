import { openSync, readSync, closeSync, statSync } from "fs";
import type { SessionSearchHit } from "./api-types";
import type { SessionInfo } from "./types";

/**
 * Cross-session search over the messages a *user* wrote.
 *
 * Only `role: "user"` entries are indexed: the panel exists to find "what did I
 * ask", and indexing assistant output would bury the user's own words in noise.
 *
 * Sessions are plain JSONL and there are hundreds of them, so the index is built
 * once into memory and then refreshed per file by `(mtimeMs, size)`. A search
 * after the first build reads no disk at all, which is what makes typing in the
 * box cheap enough to do on every keystroke.
 */

/** The wire shape is owned by `lib/api-types.ts`, which the browser can import. */
export type SearchHit = SessionSearchHit;

interface IndexedMessage {
  entryId: string;
  text: string;
  /** Lowercased, for case-insensitive subsequence matching. */
  lower: string;
  timestamp: number | null;
}

interface SessionIndexEntry {
  sessionId: string;
  name: string;
  cwd: string;
  modifiedMs: number;
  size: number;
  messages: IndexedMessage[];
}

export interface SearchIndex {
  byPath: Map<string, SessionIndexEntry>;
  /** Last time pruning ran, so it happens occasionally rather than per search. */
  prunedAt: number;
  /**
   * Last time the index was synced. A search only needs to notice files changed
   * since the last one, and stat-ing every session per keystroke is the cost
   * that made the box feel slow.
   */
  syncedAt: number;
}

const MAX_TEXT_CHARS = 4_000;
const MAX_HITS = 40;
const PRUNE_INTERVAL_MS = 60_000;
/** Re-stat the sessions at most this often; edits within it show up on the next pass. */
export const SYNC_INTERVAL_MS = 5_000;
const MAX_FILE_BYTES = 32 * 1024 * 1024;

export function createSearchIndex(): SearchIndex {
  return { byPath: new Map(), prunedAt: 0, syncedAt: 0 };
}

/** Collapse whitespace so a match on one line reads well in a single-row result. */
function normalizeText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT_CHARS);
}

function extractUserText(message: unknown): string | null {
  if (typeof message !== "object" || message === null) return null;
  const { role, content } = message as { role?: unknown; content?: unknown };
  if (role !== "user") return null;
  if (typeof content === "string") return normalizeText(content);
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const { type, text } = block as { type?: unknown; text?: unknown };
    if (type === "text" && typeof text === "string") parts.push(text);
  }
  const joined = normalizeText(parts.join(" "));
  return joined.length > 0 ? joined : null;
}

/**
 * Read one session file's user messages.
 *
 * Parsed line by line rather than through `SessionManager`: this path touches
 * every session on disk, and opening each one as a full session (with its
 * branch rehydration) would cost orders of magnitude more than reading JSON.
 */
function readUserMessages(filePath: string): IndexedMessage[] {
  const messages: IndexedMessage[] = [];
  const fd = openSync(filePath, "r");
  try {
    const { size } = statSync(filePath);
    const length = Math.min(size, MAX_FILE_BYTES);
    const buffer = Buffer.allocUnsafe(length);
    readSync(fd, buffer, 0, length, 0);
    const lines = buffer.toString("utf8").split("\n");
    for (const line of lines) {
      const trimmed = line.trim();
      // Cheap pre-filter: most lines are not user messages, and JSON.parse on
      // every line of a 10 MB transcript is the difference between 30 ms and 3 s.
      if (!trimmed.startsWith("{")) continue;
      if (!trimmed.includes('"role":"user"') && !trimmed.includes('"role": "user"')) continue;
      let parsed: { type?: unknown; id?: unknown; message?: unknown; timestamp?: unknown };
      try {
        parsed = JSON.parse(trimmed) as typeof parsed;
      } catch {
        continue;
      }
      if (parsed.type !== "message" || typeof parsed.id !== "string") continue;
      const text = extractUserText(parsed.message);
      if (!text) continue;
      messages.push({
        entryId: parsed.id,
        text,
        lower: text.toLowerCase(),
        timestamp: typeof parsed.timestamp === "number" ? parsed.timestamp : null,
      });
    }
  } finally {
    closeSync(fd);
  }
  return messages;
}

/**
 * Bring the index up to date with the session list.
 *
 * Unchanged files are skipped by `(mtimeMs, size)`; files that disappeared are
 * pruned on a timer so a stale entry cannot win a search forever.
 */
export function syncSearchIndex(index: SearchIndex, sessions: SessionInfo[], now = Date.now()): void {
  const live = new Set<string>();
  for (const session of sessions) {
    live.add(session.path);
    let stat;
    try {
      stat = statSync(session.path);
    } catch {
      continue;
    }
    const cached = index.byPath.get(session.path);
    if (cached && cached.modifiedMs === stat.mtimeMs && cached.size === stat.size
      && cached.sessionId === session.id && cached.name === (session.name ?? "")) {
      continue;
    }
    let messages: IndexedMessage[];
    try {
      messages = readUserMessages(session.path);
    } catch {
      continue;
    }
    index.byPath.set(session.path, {
      sessionId: session.id,
      name: session.name ?? "",
      cwd: session.cwd,
      modifiedMs: stat.mtimeMs,
      size: stat.size,
      messages,
    });
  }

  if (now - index.prunedAt < PRUNE_INTERVAL_MS) return;
  index.prunedAt = now;
  for (const path of index.byPath.keys()) {
    if (!live.has(path)) index.byPath.delete(path);
  }
}

/** How well a message matches, or null when it does not. */
function matchMessage(message: IndexedMessage, query: string): { score: number; highlights: SearchHit["highlights"] } | null {
  const lowerQuery = query.toLowerCase();
  const direct = message.lower.indexOf(lowerQuery);
  if (direct >= 0) {
    // An exact substring beats any fuzzy hit; earlier positions beat later ones.
    const wordStart = direct === 0 || !/\w/.test(message.lower[direct - 1] ?? "");
    return {
      score: 1_000 - Math.min(200, direct) + (wordStart ? 50 : 0),
      highlights: [{ start: direct, end: direct + lowerQuery.length }],
    };
  }

  // Subsequence match, so "tdlst" finds "TodoList". Matched ranges are not
  // contiguous, so the whole text is emphasised instead of guessing spans.
  let cursor = 0;
  let hits = 0;
  for (const char of lowerQuery) {
    if (!/\S/.test(char)) continue;
    const found = message.lower.indexOf(char, cursor);
    if (found < 0) return null;
    cursor = found + 1;
    hits += 1;
  }
  if (hits === 0) return null;
  return { score: hits, highlights: [] };
}

/**
 * Search the index. Results are grouped by recency rather than relevance alone:
 * a developer searching their own words usually wants the recent conversation.
 */
export function searchIndex(index: SearchIndex, rawQuery: string, limit = MAX_HITS): SearchHit[] {
  const query = rawQuery.trim();
  if (query.length === 0) return [];

  // The score is ranking-only, so it rides alongside the hit rather than in it:
  // a `SearchHit` must stay exactly what the browser consumes.
  const ranked: Array<{ hit: SearchHit; score: number }> = [];
  for (const entry of index.byPath.values()) {
    for (const message of entry.messages) {
      const match = matchMessage(message, query);
      if (!match) continue;
      ranked.push({
        score: match.score,
        hit: {
          sessionId: entry.sessionId,
          sessionName: entry.name,
          entryId: message.entryId,
          text: message.text,
          highlights: match.highlights,
          timestamp: message.timestamp,
          cwd: entry.cwd,
        },
      });
    }
  }

  ranked.sort((left, right) => {
    // Exact substring hits outrank scattered ones; ties favour the newer message.
    if (right.score !== left.score) return right.score - left.score;
    return (right.hit.timestamp ?? 0) - (left.hit.timestamp ?? 0);
  });
  return ranked.slice(0, limit).map((entry) => entry.hit);
}
