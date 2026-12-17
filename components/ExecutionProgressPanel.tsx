"use client";

import { useEffect, useMemo, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import {
  activityKind,
  formatElapsed,
  type ExecutionProgress,
  type ExecutionStage,
  type TurnSnapshot,
  type ProgressTask,
  type TodoStatus,
} from "@/lib/agent-progress";

interface Props {
  /** Derived once by the owning chat window; this component only renders it. */
  progress: ExecutionProgress;
  /** Collapse the panel to the edge handle. */
  onCollapse: () => void;
  /**
   * Jump the transcript to a message. Every derived fact carries the entryId it
   * came from, so "why did this fail" is one click from the evidence.
   */
  onJumpToEntry?: (entryId: string) => void;
  /**
   * Whether an entry is currently reachable. History and evidence can point at
   * another branch, or at a turn the transcript now collapses; those rows must
   * say so instead of offering a click that does nothing.
   */
  canJumpToEntry?: (entryId?: string) => boolean;
}

const STAGE_LABEL_KEY: Record<ExecutionStage, string> = {
  idle: "progress.stage.idle",
  analyzing: "progress.stage.analyzing",
  executing: "progress.stage.executing",
  finalizing: "progress.stage.finalizing",
  completed: "progress.stage.completed",
  paused: "progress.stage.paused",
  failed: "progress.stage.failed",
  aborted: "progress.stage.aborted",
};

const STAGE_COLOR: Record<ExecutionStage, string> = {
  idle: "var(--text-muted)",
  analyzing: "var(--accent)",
  executing: "var(--accent)",
  finalizing: "var(--accent)",
  completed: "var(--success)",
  paused: "var(--warning)",
  failed: "var(--danger)",
  aborted: "var(--warning)",
};

const TASK_MARKER: Record<TodoStatus, "done" | "active" | "idle" | "blocked"> = {
  completed: "done",
  abandoned: "done",
  in_progress: "active",
  pending: "idle",
  blocked: "blocked",
};

const GAUGE_RADIUS = 34;
const GAUGE_CIRCUMFERENCE = 2 * Math.PI * GAUGE_RADIUS;

/** Silence past this is worth surfacing; below it the agent is simply working. */
const STALL_WARN_MS = 60_000;
const STALL_DANGER_MS = 180_000;
const LOOP_WARN_COUNT = 2;
const LOOP_DANGER_COUNT = 5;

/** Ticks once a second only while a run is live, so the clocks stay honest. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function timeOfDay(at: number | null): string | null {
  if (at === null) return null;
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** Radial completion gauge; a null percentage rotates rather than reading 0%. */
function ProgressGauge({ percent, color, stage }: { percent: number | null; color: string; stage: string }) {
  const filled = percent === null ? GAUGE_CIRCUMFERENCE * 0.28 : GAUGE_CIRCUMFERENCE * (percent / 100);
  return (
    <div className="progress-gauge">
      <svg viewBox="0 0 80 80" width="80" height="80" aria-hidden="true">
        <circle className="progress-gauge-track" cx="40" cy="40" r={GAUGE_RADIUS} />
        <circle
          className={`progress-gauge-arc${percent === null ? " is-indeterminate" : ""}`}
          cx="40" cy="40" r={GAUGE_RADIUS}
          stroke={color}
          strokeDasharray={`${filled} ${GAUGE_CIRCUMFERENCE}`}
        />
      </svg>
      <span className="progress-gauge-value" style={{ color }}>{percent === null ? "—" : `${percent}%`}</span>
      <span className="progress-gauge-stage" style={{ color }}>{stage}</span>
    </div>
  );
}

function TaskMarker({ task }: { task: ProgressTask }) {
  const kind = TASK_MARKER[task.status];
  if (kind === "done") {
    return (
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true" style={{ color: task.status === "abandoned" ? "var(--text-dim)" : "var(--success)", flexShrink: 0, marginTop: 2 }}>
        <polyline points="2.2 6.3 4.7 8.8 9.8 3.2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (kind === "active") {
    return (
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true" style={{ color: "var(--accent)", flexShrink: 0, marginTop: 2 }}>
        <circle cx="6" cy="6" r="4.4" stroke="currentColor" strokeWidth="1.7" strokeDasharray="16 10">
          <animateTransform attributeName="transform" type="rotate" from="0 6 6" to="360 6 6" dur="1s" repeatCount="indefinite" />
        </circle>
      </svg>
    );
  }
  return (
    <span
      aria-hidden="true"
      style={{
        display: "inline-block", width: 8, height: 8, margin: "3px 2px 0", borderRadius: "50%",
        border: `1.4px ${kind === "blocked" ? "dashed" : "solid"} ${kind === "blocked" ? "var(--warning)" : "var(--text-dim)"}`,
        flexShrink: 0,
      }}
    />
  );
}

/** A threshold reading. `hint` carries the reason, so a red number explains itself. */
function Signal({
  label, value, tone = "muted", hint,
}: {
  label: string;
  value: string;
  tone?: "muted" | "ok" | "warning" | "danger";
  hint?: string | null;
}) {
  return (
    <div className={`progress-metric is-${tone}`}>
      <span className="progress-metric-label">{label}</span>
      <span className="progress-metric-value">{value}</span>
      {hint ? <span className="progress-metric-hint" title={hint}>{hint}</span> : null}
    </div>
  );
}

/**
 * One conversation turn. It answers three questions at a glance: what was asked,
 * how much of that turn's plan finished, and whether the plan was rewritten —
 * then jumps to the request that started it.
 */
function TurnHistoryRow({
  turn, isCurrent, t, onJumpToEntry, canJump,
}: {
  turn: TurnSnapshot;
  isCurrent: boolean;
  t: (key: string, params?: Record<string, string | number>) => string;
  onJumpToEntry?: (entryId: string) => void;
  /** False when the anchor is unreachable (another branch, or a collapsed turn). */
  canJump: boolean;
}) {
  // The turn's own checklist is the point of keeping the snapshot: showing only
  // "5/9 tasks" would leave the plan itself unreadable after the fact.
  const [planOpen, setPlanOpen] = useState(false);
  const changes: string[] = [];
  if (turn.delta.added > 0) changes.push(t("progress.delta.added", { count: turn.delta.added }));
  if (turn.delta.completed > 0) changes.push(t("progress.delta.completed", { count: turn.delta.completed }));
  if (turn.delta.removed > 0) changes.push(t("progress.delta.removed", { count: turn.delta.removed }));
  const time = timeOfDay(turn.at);
  const percent = turn.total > 0 ? Math.round((turn.completed / turn.total) * 100) : null;

  return (
    <li className={`progress-history-row${isCurrent ? " is-current" : ""}`}>
      <div className="progress-history-line">
      <button
        type="button"
        className="progress-history-jump"
        onClick={() => turn.entryId && onJumpToEntry?.(turn.entryId)}
        disabled={!canJump}
        title={canJump ? t("progress.jumpToTurn") : t("progress.anchorUnreachable")}
      >
        <span className="progress-history-time">{time ?? "—"}</span>
        <span className="progress-history-main">
          <span className="progress-history-prompt" title={turn.prompt ?? undefined}>
            {turn.prompt ?? t("progress.turn.noPrompt")}
          </span>
          <span className="progress-history-meta">
            {turn.total > 0
              ? t("progress.history.tasks", { completed: turn.completed, total: turn.total })
              : t("progress.turn.noPlan")}
            {percent !== null ? ` · ${percent}%` : ""}
            {turn.revisions > 1 && ` · ${t("progress.turn.revisions", { count: turn.revisions })}`}
          </span>
          {changes.length > 0 && <span className="progress-history-delta">{changes.join(" · ")}</span>}
        </span>
      </button>
      {turn.phases && turn.phases.length > 0 && (
          <span
            role="button"
            tabIndex={0}
            className="progress-history-expand"
            aria-label={t("progress.history.togglePlan")}
            aria-expanded={planOpen}
            onClick={(event) => {
              // The row itself jumps; expanding the plan must not also navigate.
              event.stopPropagation();
              setPlanOpen((open) => !open);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter" && event.key !== " ") return;
              event.preventDefault();
              event.stopPropagation();
              setPlanOpen((open) => !open);
            }}
          >
            <svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ transform: planOpen ? "rotate(90deg)" : "none", transition: "transform 0.15s" }}>
              <polyline points="3 2 7 5 3 8" />
            </svg>
          </span>
        )}
      </div>
      {planOpen && turn.phases && (
        <ol className="progress-history-plan">
          {turn.phases.map((phase) => (
            <li key={phase.name} className="progress-history-plan-phase">
              <span className="progress-history-plan-name">{phase.name}</span>
              <ul className="progress-tasks">
                {phase.tasks.map((task) => (
                  <li key={task.content} className={`progress-task is-${task.status}`}>
                    <TaskMarker task={task} />
                    <span className="progress-task-content">
                      {task.content}
                      {task.blocker ? <span className="progress-task-blocker"> ({task.blocker})</span> : null}
                    </span>
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ol>
      )}
    </li>
  );
}

export function ExecutionProgressPanel({ progress, onCollapse, onJumpToEntry, canJumpToEntry }: Props) {
  const { t } = useI18n();
  const [tasksOpen, setTasksOpen] = useState(true);
  const [historyOpen, setHistoryOpen] = useState(false);
  const now = useNow(progress.running);

  const elapsed = formatElapsed(progress.startedAt === null ? null : Math.max(0, now - progress.startedAt));
  const { todos, diagnostics } = progress;
  const percent = todos.percent;
  const hasPlan = todos.total > 0;
  const stageColor = STAGE_COLOR[progress.stage];

  // Ages are computed against the ticking clock, never stored: the derivation
  // only reruns on real state changes, so a stored duration would freeze.
  const silenceMs = progress.running && diagnostics.lastSignAt !== null
    ? Math.max(0, now - diagnostics.lastSignAt)
    : null;
  const silence = formatElapsed(silenceMs);
  const stalled = silenceMs !== null && silenceMs >= STALL_WARN_MS;
  const stalledTone = silenceMs !== null && silenceMs >= STALL_DANGER_MS ? "danger" : stalled ? "warning" : "muted";

  const loopTone = diagnostics.loopCount >= LOOP_DANGER_COUNT
    ? "danger"
    : diagnostics.loopCount >= LOOP_WARN_COUNT ? "warning" : "muted";
  const failureTone = diagnostics.failedToolCalls > 0 ? "warning" : "muted";
  const blockedTone = todos.blocked > 0 ? "warning" : "muted";

  // Say what the silence is about: "waiting on the model" and "stuck in bash"
  // are different problems with different fixes.
  const silenceAbout = useMemo(() => {
    const event = diagnostics.lastEvent;
    if (!event) return null;
    if (event.kind === "model") return t("progress.about.model");
    return event.target
      ? t("progress.about.tool", { tool: event.toolName, target: event.target })
      : t("progress.about.toolPlain", { tool: event.toolName });
  }, [diagnostics.lastEvent, t]);

  const loopHint = diagnostics.loops[0]
    ? t("progress.hint.loopTop", { tool: diagnostics.loops[0].toolName, count: diagnostics.loops[0].count })
    : diagnostics.retryAttempts > 0 ? t("progress.hint.retries", { count: diagnostics.retryAttempts }) : null;
  const failureHint = diagnostics.failures[0]
    ? `${diagnostics.failures[0].toolName}${diagnostics.failures[0].message ? `: ${diagnostics.failures[0].message}` : ""}`
    : null;

  return (
    <aside className="progress-overlay" aria-label={t("progress.title")}>
      <header className="progress-overlay-header">
        <span className="progress-panel-title">{t("progress.title")}</span>
        {progress.retrying && <span className="progress-badge is-warning">{t("progress.retrying")}</span>}
        {progress.compacting && <span className="progress-badge is-warning">{t("progress.compacting")}</span>}
        {progress.runningSubagents > 0 && (
          <span className="progress-badge">{t("progress.subagents", { count: progress.runningSubagents })}</span>
        )}
        {progress.running && progress.planCarriedOver && hasPlan && (
          <span className="progress-badge">{t("progress.previousPlan")}</span>
        )}
        <button type="button" className="progress-panel-collapse" onClick={onCollapse} title={t("progress.collapse")} aria-label={t("progress.collapse")}>
          <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <polyline points="5 2.5 9.5 7 5 11.5" />
          </svg>
        </button>
      </header>

      <section className="progress-dashboard" aria-label={t("progress.dashboard")}>
        <ProgressGauge percent={percent} color={stageColor} stage={t(STAGE_LABEL_KEY[progress.stage])} />
        <div className="progress-metrics">
          <Signal label={t("progress.metric.elapsed")} value={elapsed ?? "—"} tone={progress.running ? "ok" : "muted"} />
          <Signal
            label={t("progress.metric.tasks")}
            value={hasPlan ? `${todos.resolved}/${todos.total}` : "—"}
            tone={todos.blocked > 0 ? "warning" : "muted"}
            hint={hasPlan ? t("progress.metric.tasksHint", { open: todos.open }) : null}
          />
          <Signal label={t("progress.metric.silence")} value={silence ?? "—"} tone={stalledTone} hint={stalled ? silenceAbout : null} />
          <Signal label={t("progress.metric.loops")} value={String(diagnostics.loopCount)} tone={loopTone} hint={loopHint} />
          <Signal
            label={t("progress.metric.failed")}
            value={String(diagnostics.failedToolCalls)}
            tone={failureTone}
            hint={failureHint
              ? t("progress.hint.failuresShown", {
                  shown: diagnostics.failures.length,
                  total: diagnostics.failedToolCalls,
                  detail: failureHint,
                })
              : null}
          />
          <Signal label={t("progress.metric.blocked")} value={String(todos.blocked)} tone={blockedTone} hint={todos.currentTask?.blocker ?? null} />
        </div>
      </section>

      <div className="progress-overlay-body">
        {/* Evidence: what actually went wrong, with a jump to the message. */}
        {(diagnostics.failures.length > 0 || diagnostics.loops.length > 0) && (
          <section className="progress-evidence" aria-label={t("progress.evidence")}>
            {diagnostics.failures.map((failure) => (
              <button
                key={failure.toolCallId}
                type="button"
                className="progress-evidence-row is-error"
                onClick={() => failure.entryId && onJumpToEntry?.(failure.entryId)}
                disabled={!canJumpToEntry?.(failure.entryId)}
                title={canJumpToEntry?.(failure.entryId) ? t("progress.jumpToMessage") : t("progress.anchorUnreachable")}
              >
                <span className="progress-evidence-tool">{failure.toolName}</span>
                <span className="progress-evidence-text">{failure.message ?? failure.target ?? "—"}</span>
                {failure.at !== null && <span className="progress-evidence-time">{timeOfDay(failure.at)}</span>}
              </button>
            ))}
            {diagnostics.loops.map((loop) => (
              <button
                key={`${loop.toolName}-${loop.at ?? loop.target ?? ""}`}
                type="button"
                className="progress-evidence-row is-loop"
                onClick={() => loop.entryId && onJumpToEntry?.(loop.entryId)}
                disabled={!canJumpToEntry?.(loop.entryId)}
                title={canJumpToEntry?.(loop.entryId) ? t("progress.jumpToMessage") : t("progress.anchorUnreachable")}
              >
                <span className="progress-evidence-tool">{loop.toolName}</span>
                <span className="progress-evidence-text">
                  {loop.target ?? "—"}
                  <span className="progress-evidence-count">×{loop.count}</span>
                </span>
                {loop.at !== null && <span className="progress-evidence-time">{timeOfDay(loop.at)}</span>}
              </button>
            ))}
          </section>
        )}

        {/* The plan as a checklist: what is being done, in what order. */}
        <section className="progress-section" aria-label={t("progress.phases")}>
          <button type="button" className="progress-section-toggle" onClick={() => setTasksOpen((open) => !open)} aria-expanded={tasksOpen}>
            <svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ transform: tasksOpen ? "rotate(90deg)" : "none", transition: "transform 0.15s" }}>
              <polyline points="3 2 7 5 3 8" />
            </svg>
            <span className="progress-section-title">{t("progress.phases")}</span>
            {hasPlan && <span className="progress-section-count">{todos.completed}/{todos.total}</span>}
          </button>
          {tasksOpen && (
            hasPlan ? (
              <div className="progress-current-bar">
                <span className="progress-current-phase">{todos.currentPhase ?? "—"}</span>
                <span className="progress-current-sep" aria-hidden="true">·</span>
                <span className="progress-current" title={todos.currentTask?.content}>
                  {todos.currentTask
                    ? todos.currentTask.content
                    : progress.planCarriedOver && progress.running
                      ? t("progress.awaitingPlan")
                      : t("progress.allDone")}
                </span>
              </div>
            ) : (
              <p className="progress-empty">{t("progress.noPlan")}</p>
            )
          )}
          {tasksOpen && hasPlan && (
            <ol className="progress-phases">
              {progress.phases.map((phase) => {
                const phaseDone = phase.tasks.every((task) => task.status === "completed" || task.status === "abandoned");
                const phaseActive = !phaseDone && phase.tasks.some((task) => task.status === "in_progress");
                return (
                  <li key={phase.name} className={`progress-phase${phaseDone ? " is-done" : ""}${phaseActive ? " is-active" : ""}`}>
                    <div className="progress-phase-name">
                      <span>{phase.name}</span>
                      <span className="progress-phase-progress">
                        {phase.tasks.filter((task) => task.status === "completed").length}/{phase.tasks.length}
                      </span>
                    </div>
                    <ul className="progress-tasks">
                      {phase.tasks.map((task) => (
                        <li key={task.content} className={`progress-task is-${task.status}`}>
                          <TaskMarker task={task} />
                          <span className="progress-task-content">
                            {task.content}
                            {task.blocker ? <span className="progress-task-blocker"> ({task.blocker})</span> : null}
                            {task.details ? <span className="progress-task-details">{task.details}</span> : null}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </li>
                );
              })}
            </ol>
          )}
        </section>

        {/* Conversation turns: each one keeps the plan it ended with. */}
        {progress.turnHistory.length > 1 && (
          <section className="progress-section" aria-label={t("progress.history")}>
            <button type="button" className="progress-section-toggle" onClick={() => setHistoryOpen((open) => !open)} aria-expanded={historyOpen}>
              <svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ transform: historyOpen ? "rotate(90deg)" : "none", transition: "transform 0.15s" }}>
                <polyline points="3 2 7 5 3 8" />
              </svg>
              <span className="progress-section-title">{t("progress.history")}</span>
              <span className="progress-section-count">{progress.turnHistory.length}</span>
            </button>
            {historyOpen && (
              <ol className="progress-history">
                {progress.turnHistory.map((turn, index) => (
                  <TurnHistoryRow
                    key={turn.turnId}
                    turn={turn}
                    isCurrent={index === 0}
                    t={t}
                    onJumpToEntry={onJumpToEntry}
                    canJump={canJumpToEntry?.(turn.entryId) ?? false}
                  />
                ))}
              </ol>
            )}
          </section>
        )}

      </div>
      {/* The running command stays pinned: it is the one live fact, and a long
          plan must not scroll it out of view. */}
      {progress.running && progress.currentAction && (
        <div className="progress-doing">
          <span className="progress-doing-verb">{t(`progress.verb.${activityKind(progress.currentAction.toolName)}`)}</span>
          {progress.currentAction.target && (
            <code className="progress-doing-target" title={progress.currentAction.target}>{progress.currentAction.target}</code>
          )}
        </div>
      )}
    </aside>
  );
}
