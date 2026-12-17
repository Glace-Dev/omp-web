import type { AgentMessage, AssistantMessage, ToolCallContent, ToolResultMessage, UserMessage } from "./types";
import { isEditToolName, isWriteToolName } from "./tool-names";

/**
 * Execution progress for one chat session, derived only from facts the runtime
 * already produced: omp's `todo` results, `toolCall` blocks and their
 * `toolResult` entries, plus live `tool_execution_start` args.
 *
 * The panel's job is to tell a developer *why* a run needs attention and *where*
 * it happened, so every derived fact keeps the evidence and the transcript
 * anchor (`entryId`) needed to jump to it. Nothing is inferred from prose and no
 * model call is added.
 */

export type TodoStatus = "pending" | "in_progress" | "completed" | "abandoned" | "blocked";

export interface ProgressTask {
  content: string;
  status: TodoStatus;
  blocker?: string;
  /** Free-form detail the model attached to a task, when it did. */
  details?: string;
  notes?: string[];
}

export interface ProgressPhase {
  name: string;
  tasks: ProgressTask[];
}

export type ExecutionStage =
  | "idle"
  | "analyzing"
  | "executing"
  | "finalizing"
  | "completed"
  | "paused"
  | "failed"
  | "aborted";

export type ActivityStatus = "running" | "done" | "error";

export interface ToolActivity {
  id: string;
  toolName: string;
  target: string | null;
  status: ActivityStatus;
}

export interface TodoSummary {
  total: number;
  completed: number;
  /** Completed plus abandoned: work that will not be picked up again. */
  resolved: number;
  open: number;
  inProgress: number;
  blocked: number;
  /** Completed share of the plan, 0–100; `null` without a plan. */
  percent: number | null;
  currentTask: ProgressTask | null;
  currentPhase: string | null;
}

/**
 * The plan as it stood when one conversation turn ended.
 *
 * History is keyed by *turn*, not by plan revision: a single request can rewrite
 * its todos many times, and what a developer wants to jump back to is the turn
 * that did it, not each intermediate write.
 */
export interface TurnSnapshot {
  /** Stable key: the user message that opened the turn (or a synthetic index). */
  turnId: string;
  /** Message index of the turn's user message, so "current turn" is decidable. */
  index: number;
  /** Transcript anchor of that user message — where a click jumps to. */
  entryId?: string;
  /** Newest timestamp seen in the turn. */
  at: number | null;
  /** First ~60 chars of the request, so rows are recognisable. */
  prompt: string | null;
  /** The turn's plan, or null when it never created one. */
  phases: ProgressPhase[] | null;
  completed: number;
  total: number;
  /** How many times the turn rewrote its plan. */
  revisions: number;
  /** Change in completed tasks versus the previous turn's final plan. */
  delta: { added: number; removed: number; completed: number };
}

/** A failed tool call, with the reason the runtime reported. */
export interface ToolFailure {
  toolCallId: string;
  toolName: string;
  target: string | null;
  /** First line of the error the tool returned. */
  message: string | null;
  at: number | null;
  entryId?: string;
}

/** The same tool re-run with identical arguments. */
export interface LoopGroup {
  toolName: string;
  target: string | null;
  count: number;
  /** Anchor of the first occurrence. */
  entryId?: string;
  at: number | null;
}

export interface ExecutionProgress {
  stage: ExecutionStage;
  running: boolean;
  /**
   * The listed plan predates the current request. omp keeps todo phases on the
   * branch; without this a finished plan reports a fresh request as done.
   */
  planCarriedOver: boolean;
  todos: TodoSummary;
  phases: ProgressPhase[];
  /** One snapshot per conversation turn, newest first, bounded. */
  turnHistory: TurnSnapshot[];
  /** The single tool call worth showing: running now, else the most recent. */
  currentAction: ToolActivity | null;
  /** When the current request's user message was written; drives the timer. */
  startedAt: number | null;
  runningSubagents: number;
  retrying: boolean;
  compacting: boolean;
  diagnostics: ProgressDiagnostics;
}

/**
 * Signals the panel can defend from the transcript alone.
 *
 * Nothing here duplicates the session-info popover (tokens, cost, message and
 * tool totals) or the transcript's own tool feed. These are the reasons a run
 * may need intervention, each carrying its evidence so the panel can say *why*.
 *
 * There is deliberately no "hallucination score": nothing in the runtime
 * measures truthfulness.
 */
export interface ProgressDiagnostics {
  failedToolCalls: number;
  repeatedToolCalls: number;
  retryAttempts: number;
  /** Repeated calls plus retries. */
  loopCount: number;
  /** Timestamp of the newest observable work; ages are computed by the panel. */
  lastSignAt: number | null;
  /** Newest first, bounded. */
  failures: ToolFailure[];
  /** Newest first, bounded. */
  loops: LoopGroup[];
  /** What the run last did, so "silent" can say what it is silent *about*. */
  lastEvent:
    | { kind: "model"; at: number | null }
    | { kind: "tool"; toolName: string; target: string | null; at: number | null }
    | null;
}

export interface DeriveProgressInput {
  messages: AgentMessage[];
  /** Parallel to `messages`; supplies transcript anchors for jumping. */
  entryIds?: string[];
  agentRunning: boolean;
  /** Tool calls the runtime reported as executing (`tool_execution_start`). */
  runningTools?: Array<{ id: string; name: string; input?: Record<string, unknown> }>;
  subagents?: Array<{ status: string }>;
  retryInfo?: { attempt: number } | null;
  retryAttempts?: number;
  isCompacting?: boolean;
  /** Plan snapshot from `get_state`, used only when the transcript has none. */
  runtimeTodoPhases?: unknown;
  /** Live timestamp of the newest runtime event, preferred over transcript ones. */
  lastSignAt?: number | null;
  /** Bounds on retained lists. */
  turnHistoryLimit?: number;
  evidenceLimit?: number;
}

const TODO_STATUSES: readonly TodoStatus[] = ["pending", "in_progress", "completed", "abandoned", "blocked"];
const DEFAULT_TURN_HISTORY_LIMIT = 30;
const MAX_PROMPT_CHARS = 60;
const DEFAULT_EVIDENCE_LIMIT = 5;
const MAX_TARGET_CHARS = 96;
const MAX_ERROR_CHARS = 180;

export function isTodoStatus(value: unknown): value is TodoStatus {
  return typeof value === "string" && (TODO_STATUSES as readonly string[]).includes(value);
}

export function isTodoToolName(toolName: string | undefined): boolean {
  if (!toolName) return false;
  const name = toolName.toLowerCase();
  return name === "todo" || name.endsWith(".todo") || name.endsWith("_todo") || name.endsWith("/todo");
}

/** Truncate tool arguments to one readable line; paths and commands can be long. */
function oneLine(value: string, max = MAX_TARGET_CHARS): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  return collapsed.length > max ? `${collapsed.slice(0, max - 1)}…` : collapsed;
}

/** Parse a `todo` result's `details.phases`; the one place raw detail data is read. */
function parseTodoPhases(raw: unknown, op?: unknown): ProgressPhase[] | null {
  if (op === "view" || !Array.isArray(raw)) return null;
  const phases: ProgressPhase[] = [];
  for (const candidate of raw) {
    if (typeof candidate !== "object" || candidate === null) continue;
    const { name, tasks } = candidate as { name?: unknown; tasks?: unknown };
    if (typeof name !== "string" || !Array.isArray(tasks)) continue;
    const parsed: ProgressTask[] = [];
    for (const task of tasks) {
      if (typeof task !== "object" || task === null) continue;
      const { content, status, blocker, details, notes } = task as {
        content?: unknown; status?: unknown; blocker?: unknown; details?: unknown; notes?: unknown;
      };
      if (typeof content !== "string" || !isTodoStatus(status)) continue;
      parsed.push({
        content,
        status,
        ...(typeof blocker === "string" && blocker.length > 0 ? { blocker } : {}),
        ...(typeof details === "string" && details.length > 0 ? { details } : {}),
        ...(Array.isArray(notes) ? { notes: notes.filter((note): note is string => typeof note === "string") } : {}),
      });
    }
    if (parsed.length > 0) phases.push({ name, tasks: parsed });
  }
  return phases.length > 0 ? phases : null;
}

/** Phases a `todo init` call declared, available before its result lands. */
function parseInitPhases(input: Record<string, unknown> | undefined): ProgressPhase[] | null {
  const list = input?.list;
  if (!Array.isArray(list)) return null;
  const phases: ProgressPhase[] = [];
  for (const candidate of list) {
    if (typeof candidate !== "object" || candidate === null) continue;
    const { phase, items } = candidate as { phase?: unknown; items?: unknown };
    if (typeof phase !== "string" || !Array.isArray(items)) continue;
    const tasks: ProgressTask[] = [];
    for (const item of items) {
      if (typeof item === "string" && item.length > 0) tasks.push({ content: item, status: "pending" });
    }
    if (tasks.length > 0) phases.push({ name: phase, tasks });
  }
  return phases.length > 0 ? phases : null;
}

function todoPhasesFromResult(result: ToolResultMessage): ProgressPhase[] | null {
  if (result.isError) return null;
  const details = result.details;
  if (typeof details !== "object" || details === null) return null;
  const { op, phases } = details as { op?: unknown; phases?: unknown };
  return parseTodoPhases(phases, op);
}

type ToolCall = Pick<ToolCallContent, "toolCallId" | "toolName" | "input">;

function assistantToolCalls(message: AgentMessage): ToolCall[] {
  if (message.role !== "assistant") return [];
  const content = (message as AssistantMessage).content;
  if (!Array.isArray(content)) return [];
  const calls: ToolCall[] = [];
  for (const block of content) {
    if (block?.type === "toolCall" && block.toolCallId) {
      calls.push({ toolCallId: block.toolCallId, toolName: block.toolName, input: block.input });
    }
  }
  return calls;
}

function firstString(input: Record<string, unknown> | undefined, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = input?.[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return null;
}

/** The most identifying argument of a tool call, for one-line summaries. */
export function describeToolTarget(toolName: string, input: Record<string, unknown> | undefined): string | null {
  const name = toolName.toLowerCase();
  if (name === "bash" || name.endsWith(".bash") || name.endsWith("_bash")) {
    const command = firstString(input, ["command", "cmd"]);
    return command ? oneLine(command) : null;
  }
  if (name === "task" || name.includes("subagent")) {
    const task = firstString(input, ["description", "task", "prompt"]);
    return task ? oneLine(task) : null;
  }
  if (name === "grep" || name.includes("search")) {
    const pattern = firstString(input, ["pattern", "query", "regex"]);
    const scope = firstString(input, ["path", "glob", "file_path"]);
    if (pattern && scope) return oneLine(`${pattern} in ${scope}`);
    return pattern ? oneLine(pattern) : null;
  }
  if (name === "glob" || name === "find") {
    const pattern = firstString(input, ["pattern", "glob", "query"]);
    return pattern ? oneLine(pattern) : null;
  }
  const path = firstString(input, ["file_path", "path", "notebook_path", "target"]);
  if (path) return oneLine(path);
  const titled = firstString(input, ["title", "description", "name"]);
  return titled ? oneLine(titled) : null;
}

/** First readable line of a tool error; null when the tool returned none. */
function errorMessage(result: ToolResultMessage): string | null {
  for (const block of result.content) {
    if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
      const firstLine = block.text.split("\n").find((line) => line.trim());
      if (firstLine) return oneLine(firstLine, MAX_ERROR_CHARS);
    }
  }
  return null;
}

function summarize(phases: ProgressPhase[]): TodoSummary {
  let total = 0;
  let completed = 0;
  let resolved = 0;
  let inProgress = 0;
  let blocked = 0;
  let currentTask: ProgressTask | null = null;
  let currentPhase: string | null = null;

  for (const phase of phases) {
    for (const task of phase.tasks) {
      total += 1;
      if (task.status === "completed") {
        completed += 1;
        resolved += 1;
      } else if (task.status === "abandoned") {
        resolved += 1;
      } else if (task.status === "in_progress") {
        inProgress += 1;
      } else if (task.status === "blocked") {
        blocked += 1;
      }
      if (!currentTask && task.status === "in_progress") {
        currentTask = task;
        currentPhase = phase.name;
      }
    }
  }
  // Without an explicit in-progress task the next actionable one is the answer
  // to "what is being worked on", not nothing.
  if (!currentTask) {
    for (const phase of phases) {
      const next = phase.tasks.find((task) => task.status === "pending" || task.status === "blocked");
      if (next) {
        currentTask = next;
        currentPhase = phase.name;
        break;
      }
    }
  }

  return {
    total,
    completed,
    resolved,
    open: total - resolved,
    inProgress,
    blocked,
    percent: total > 0 ? Math.round((resolved / total) * 100) : null,
    currentTask,
    currentPhase,
  };
}

function deltaAgainst(previous: TurnSnapshot | undefined, phases: ProgressPhase[]) {
  const previousTasks = new Map<string, TodoStatus>();
  for (const phase of previous?.phases ?? []) {
    for (const task of phase.tasks) previousTasks.set(task.content, task.status);
  }
  let added = 0;
  let completed = 0;
  let seen = 0;
  for (const phase of phases) {
    for (const task of phase.tasks) {
      seen += 1;
      const before = previousTasks.get(task.content);
      if (before === undefined) added += 1;
      else if (before !== "completed" && task.status === "completed") completed += 1;
    }
  }
  // Tasks the model dropped from the plan.
  const removed = Math.max(0, previousTasks.size - (seen - added));
  return { added, removed, completed };
}

/**
 * One forward pass collecting the plan per conversation turn, plus failures,
 * repeated calls and the newest sign of work.
 *
 * A turn opens at a user message and closes at the next one; its snapshot keeps
 * the *final* plan plus how many times it was rewritten. Per-revision history
 * was the wrong unit: a single request rewrites its todos many times, and what a
 * developer jumps back to is the turn.
 */
function scanTranscript(
  messages: AgentMessage[],
  entryIds: string[] | undefined,
  turnHistoryLimit: number,
  evidenceLimit: number,
) {
  const results = new Map<string, ToolResultMessage>();
  const callTargets = new Map<string, { toolName: string; target: string | null }>();
  /** todo init calls whose result has not arrived yet. */
  const pendingInit = new Map<string, ProgressPhase[]>();

  const turns: TurnSnapshot[] = [];
  const failures: ToolFailure[] = [];
  const loopsBySignature = new Map<string, LoopGroup>();
  let lastCalls: ToolCall[] = [];
  let lastSignAt: number | null = null;
  let lastEvent: ProgressDiagnostics["lastEvent"] = null;
  let lastUserTimestamp: number | null = null;
  let lastUserIndex = -1;
  let lastAssistantStopReason: string | undefined;
  let failedToolCalls = 0;
  let repeatedToolCalls = 0;

  // The turn currently being accumulated, and its latest plan. Both live in a
  // mutable holder so the closures below do not narrow them to `never`.
  const live: { turn: TurnSnapshot | null; plan: ProgressPhase[] | null } = { turn: null, plan: null };

  const openTurn = (index: number, message: UserMessage) => {
    const text = typeof message.content === "string"
      ? message.content
      : message.content.filter((block) => block.type === "text").map((block) => block.text).join(" ");
    live.turn = {
      turnId: entryIds?.[index] ?? `turn-${index}`,
      index,
      ...(entryIds?.[index] ? { entryId: entryIds[index] } : {}),
      at: typeof message.timestamp === "number" ? message.timestamp : null,
      prompt: text.trim() ? oneLine(text, MAX_PROMPT_CHARS) : null,
      phases: null,
      completed: 0,
      total: 0,
      revisions: 0,
      delta: { added: 0, removed: 0, completed: 0 },
    };
    live.plan = null;
  };

  const closeTurn = () => {
    const turn = live.turn;
    if (!turn) return;
    const previous = turns[turns.length - 1];
    const phases = live.plan;
    const summary = phases ? summarize(phases) : null;
    turns.push({
      ...turn,
      phases,
      completed: summary?.completed ?? 0,
      total: summary?.total ?? 0,
      delta: phases ? deltaAgainst(previous, phases) : { added: 0, removed: 0, completed: 0 },
    });
    if (turns.length > turnHistoryLimit * 3) turns.splice(0, turns.length - turnHistoryLimit * 3);
    live.turn = null;
    live.plan = null;
  };

  const notePlan = (phases: ProgressPhase[]) => {
    if (!live.turn) return;
    live.plan = phases;
    live.turn.revisions += 1;
  };

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];

    if (message.role === "user") {
      // A new user message closes the previous turn before opening this one.
      closeTurn();
      openTurn(index, message);
      lastUserIndex = index;
      if (typeof message.timestamp === "number") lastUserTimestamp = message.timestamp;
      continue;
    }

    if (message.role === "assistant") {
      const assistant = message as AssistantMessage;
      lastAssistantStopReason = assistant.stopReason;
      if (typeof assistant.timestamp === "number") {
        lastSignAt = Math.max(lastSignAt ?? 0, assistant.timestamp);
        lastEvent = { kind: "model", at: assistant.timestamp };
        if (live.turn) live.turn.at = assistant.timestamp;
      }
      const calls = assistantToolCalls(message);
      if (calls.length > 0) lastCalls = calls;
      for (const call of calls) {
        callTargets.set(call.toolCallId, {
          toolName: call.toolName,
          target: describeToolTarget(call.toolName, call.input),
        });
        const signature = `${call.toolName}\u0000${JSON.stringify(call.input ?? {})}`;
        const existing = loopsBySignature.get(signature);
        if (existing) {
          existing.count += 1;
          repeatedToolCalls += 1;
        } else {
          loopsBySignature.set(signature, {
            toolName: call.toolName,
            target: describeToolTarget(call.toolName, call.input),
            count: 1,
            ...(entryIds?.[index] ? { entryId: entryIds[index] } : {}),
            at: typeof assistant.timestamp === "number" ? assistant.timestamp : null,
          });
        }
        // A plan can exist as arguments before its result lands.
        if (isTodoToolName(call.toolName)) {
          const parsed = parseInitPhases(call.input);
          if (parsed) {
            pendingInit.set(call.toolCallId, parsed);
            notePlan(parsed);
          }
        }
      }
      continue;
    }

    if (message.role === "toolResult") {
      const result = message as ToolResultMessage;
      const callId = result.toolCallId;
      if (callId) results.set(callId, result);
      if (typeof result.timestamp === "number") {
        lastSignAt = Math.max(lastSignAt ?? 0, result.timestamp);
        if (live.turn) live.turn.at = result.timestamp;
      }
      const known = callId ? callTargets.get(callId) : undefined;
      if (known) {
        lastEvent = {
          kind: "tool",
          toolName: known.toolName,
          target: known.target,
          at: typeof result.timestamp === "number" ? result.timestamp : null,
        };
      }

      if (result.isError) {
        failedToolCalls += 1;
        if (failures.length < evidenceLimit) {
          failures.push({
            toolCallId: callId ?? `error-${index}`,
            toolName: known?.toolName ?? result.toolName ?? "tool",
            target: known?.target ?? null,
            message: errorMessage(result),
            at: typeof result.timestamp === "number" ? result.timestamp : null,
            ...(entryIds?.[index] ? { entryId: entryIds[index] } : {}),
          });
        }
      }

      if (isTodoToolName(result.toolName)) {
        const confirmed = todoPhasesFromResult(result);
        if (confirmed) {
          pendingInit.delete(callId ?? "");
          notePlan(confirmed);
        }
      }
    }
  }
  closeTurn();

  // Newest turn first.
  const turnHistory = [...turns].reverse().slice(0, turnHistoryLimit);
  const loops = [...loopsBySignature.values()]
    .filter((loop) => loop.count > 1)
    .sort((left, right) => (right.at ?? 0) - (left.at ?? 0))
    .slice(0, evidenceLimit);

  return {
    results,
    lastCalls,
    turns,
    turnHistory,
    failures: [...failures].reverse(),
    loops,
    lastSignAt,
    lastEvent,
    lastUserTimestamp,
    lastUserIndex,
    lastAssistantStopReason,
    counters: { failedToolCalls, repeatedToolCalls },
  };
}

/**
 * The single call worth showing: a live one, else the newest recorded call.
 * A feed would duplicate the transcript, so only this one row is derived.
 */
function currentAction(
  calls: ToolCall[],
  results: Map<string, ToolResultMessage>,
  runningTools: NonNullable<DeriveProgressInput["runningTools"]>,
  agentRunning: boolean,
): ToolActivity | null {
  const live = runningTools[0];
  if (live) {
    return {
      id: live.id,
      toolName: live.name,
      target: describeToolTarget(live.name, live.input),
      status: "running",
    };
  }

  const call = calls[0];
  if (!call) return null;
  const result = results.get(call.toolCallId);
  return {
    id: call.toolCallId,
    toolName: call.toolName,
    target: describeToolTarget(call.toolName, call.input),
    // A call with no result while the run is live is still in flight. Outside a
    // run the transcript is settled, so a missing result is not "running".
    status: result ? (result.isError ? "error" : "done") : agentRunning ? "running" : "done",
  };
}

export function deriveExecutionProgress(input: DeriveProgressInput): ExecutionProgress {
  const {
    messages,
    entryIds,
    agentRunning,
    runningTools = [],
    subagents = [],
    retryInfo = null,
    retryAttempts = 0,
    isCompacting = false,
    runtimeTodoPhases,
    lastSignAt: liveSignAt,
    turnHistoryLimit = DEFAULT_TURN_HISTORY_LIMIT,
    evidenceLimit = DEFAULT_EVIDENCE_LIMIT,
  } = input;

  const scan = scanTranscript(messages, entryIds, turnHistoryLimit, evidenceLimit);
  // The current turn is the last one opened; its plan decides the live stage.
  const currentTurn = scan.turns[scan.turns.length - 1];
  const currentPlan = currentTurn?.phases ?? null;
  // The transcript is authoritative; the runtime snapshot only fills in when
  // compaction removed every `todo` result.
  const fallbackPhases = currentPlan ? null : parseTodoPhases(runtimeTodoPhases);
  const phases = currentPlan ?? fallbackPhases ?? [];
  const baseTodos = summarize(phases);
  // A plan from an earlier turn describes that turn's work: it stays listed, but
  // a resolved one cannot speak for the running request.
  const carriedOver = currentTurn ? currentTurn.index <= scan.lastUserIndex && currentTurn.phases === null : true;
  const todos = carriedOver && agentRunning && baseTodos.total > 0 && baseTodos.open === 0
    ? { ...baseTodos, percent: null }
    : baseTodos;

  let stage: ExecutionStage;
  if (agentRunning) {
    // `percent === null` here means "no plan for this request", so the run is
    // starting over rather than wrapping up.
    stage = todos.total === 0 || todos.percent === null ? "analyzing" : todos.open > 0 ? "executing" : "finalizing";
  } else if (scan.lastAssistantStopReason === "aborted") {
    stage = "aborted";
  } else if (scan.lastAssistantStopReason === "error") {
    stage = "failed";
  } else if (todos.total === 0) {
    stage = "idle";
  } else if (todos.open > 0) {
    stage = "paused";
  } else {
    stage = "completed";
  }

  const attempts = Math.max(retryAttempts, retryInfo?.attempt ?? 0);
  const loopCount = scan.counters.repeatedToolCalls + attempts;

  return {
    stage,
    running: agentRunning,
    planCarriedOver: carriedOver,
    todos,
    phases,
    turnHistory: scan.turnHistory,
    currentAction: currentAction(scan.lastCalls, scan.results, runningTools, agentRunning),
    // Ages are computed by the panel against a ticking clock: this snapshot only
    // changes when real state does, so a stored duration would freeze.
    startedAt: agentRunning ? scan.lastUserTimestamp : null,
    runningSubagents: subagents.filter((subagent) => subagent.status === "running" || subagent.status === "pending").length,
    retrying: Boolean(retryInfo && retryInfo.attempt > 0),
    compacting: isCompacting,
    diagnostics: {
      failedToolCalls: scan.counters.failedToolCalls,
      repeatedToolCalls: scan.counters.repeatedToolCalls,
      retryAttempts: attempts,
      loopCount,
      // Prefer what the runtime observed; transcript timestamps lag a streaming
      // response, which is exactly the state a stalled run sits in.
      lastSignAt: agentRunning ? (liveSignAt ?? scan.lastSignAt) : null,
      failures: scan.failures,
      loops: scan.loops,
      lastEvent: agentRunning ? scan.lastEvent : null,
    },
  };
}

/** `1h 02m`, `03:42`, `7s` — compact enough for a status row. */
export function formatElapsed(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null;
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  if (minutes > 0) return `${minutes}:${String(seconds).padStart(2, "0")}`;
  return `${seconds}s`;
}

/**
 * How an activity reads in the panel. `kind` selects the verb; unknown tools
 * fall back to the raw tool name so nothing is silently mislabelled.
 */
export type ActivityKind = "read" | "write" | "edit" | "bash" | "search" | "delegate" | "plan" | "other";

export function activityKind(toolName: string): ActivityKind {
  const name = toolName.toLowerCase();
  if (isTodoToolName(name)) return "plan";
  // Reuse the chat views' predicates so a namespaced MCP tool is classified the
  // same way here as in the transcript.
  if (isEditToolName(name)) return "edit";
  if (isWriteToolName(name)) return "write";
  if (name === "read" || name.startsWith("read_") || name.endsWith(".read") || name.endsWith("_read")) return "read";
  if (name === "bash" || name.includes("shell") || name.includes("terminal")) return "bash";
  if (name === "grep" || name === "glob" || name === "find" || name.includes("search")) return "search";
  if (name === "task" || name.includes("subagent")) return "delegate";
  return "other";
}
