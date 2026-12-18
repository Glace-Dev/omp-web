import type { ExtensionAPI, ToolCallEvent } from "@oh-my-pi/pi-coding-agent";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";

type EffortMode = "auto" | "fast" | "deep";

export const FAST_THINKING_CHAR_LIMIT = 2_500;
export const FAST_SEARCH_LIMIT = 3;
const FAST_TIME_LIMIT_MS = 120_000;
const SIMPLE_QUESTION = /(?:\?|？|吗[？?]?$|是否|是不是|能否|可以吗|在哪|哪里|是什么|怎么用|确认一下|简单看下)/i;
const DEEP_TASK = /(?:修改|实现|重构|修复|新增|删除|迁移|设计|架构|跨文件|多文件|彻底优化|implement|refactor|rewrite|migrate|architecture|multiple files|across files|fix|add feature)/i;
const SETUP_COMMAND = /(?:^|[;&|\s])(?:bun\s+install|npm\s+install|pnpm\s+install|yarn(?:\s+install)?|python\s+-m\s+venv|docker\s+compose\s+up)(?:\s|$)/i;
const SEARCH_COMMAND = /(?:^|[;&|\s])(?:rg|grep|find)(?:\s|$)/i;
const REVERSAL = /(?:\bactually\s*,?\s*wait\b|\blet me reconsider\b|\bhmm\s*,?\s*(?:wait|one more consideration)\b|\breconsider(?:ing)?\b|等等(?:，|,)?(?:不对|再想)|重新(?:考虑|检查)|再想一下|实际上)/gi;
const WORK_RULES = `Follow the user's requested scope and acceptance criteria. Keep code comments short and explain only non-obvious intent. Ask before acting when an unresolved business choice changes the implementation. State verified facts separately from assumptions; do not present guesses as facts. Do not restart a settled decision without new evidence. Do not expand into adjacent risks, install dependencies, or build a test environment unless the user or host requires it. For long tasks, continue with evidence and checkpoints; do not impose arbitrary search limits. Stop once acceptance criteria and mandatory checks are satisfied.`;

export function isFastQuestion(prompt: string): boolean {
  const text = prompt.trim();
  return text.length <= 320 && SIMPLE_QUESTION.test(text) && !DEEP_TASK.test(text);
}

function hasSearchCall(event: ToolCallEvent): boolean {
  return event.toolName === "grep" || event.toolName === "glob"
    || (event.toolName === "bash" && SEARCH_COMMAND.test(String(event.input.command ?? "")));
}

function overlongCodeComment(event: ToolCallEvent): boolean {
  if (event.toolName !== "edit") return false;
  const path = typeof event.input.path === "string" ? event.input.path : "";
  if (!/\.(?:[cm]?[jt]sx?|tsx?|py|go|rs|java|cs|cpp|h|css|scss)$/i.test(path)) return false;
  const additions = Object.entries(event.input)
    .filter(([key]) => /new|insert|patch|replacement|content/i.test(key))
    .flatMap(([, value]) => typeof value === "string" ? [value] : [JSON.stringify(value)]);
  return additions.some((value) => value.split(/\r?\n/).some((line) => {
    const candidate = line.replace(/^\s*\+\s?/, "");
    return candidate.length > 180 && /^\s*(?:\/\/|#|\/\*|\*|<!--)/.test(candidate);
  }));
}

export default function efficiencyRouter(pi: ExtensionAPI): void {
  let mode: EffortMode = "auto";
  let fastTurn = false;
  let setupAllowed = false;
  let currentPrompt = "";
  let searchCalls = 0;
  let deniedCalls = 0;
  let continueOnce = false;
  let thinkingChars = 0;
  const seenToolCalls = new Set<string>();
  let thinkingBuffer = "";
  let abortedThisMessage = false;
  let thinkingTimer: ReturnType<typeof setTimeout> | undefined;

  const clearThinkingTimer = () => {
    if (thinkingTimer) clearTimeout(thinkingTimer);
    thinkingTimer = undefined;
  };

  const resetThinking = () => {
    thinkingChars = 0;
    thinkingBuffer = "";
    abortedThisMessage = false;
    clearThinkingTimer();
  };

  const stopFastTurn = (reason: string, ctx: Parameters<Parameters<ExtensionAPI["on"]>[1]>[1]) => {
    if (abortedThisMessage) return;
    abortedThisMessage = true;
    clearThinkingTimer();
    ctx.ui.setStatus("effort-watchdog", reason);
    ctx.ui.notify(reason, "warning");
    ctx.abort();
  };

  pi.registerCommand("effort", {
    description: "Set automatic, fast, deep, or continue-current-turn reasoning",
    handler: async (args, ctx) => {
      const requested = args.trim().toLowerCase();
      if (requested === "fast" || requested === "deep" || requested === "auto") {
        mode = requested;
        fastTurn = requested === "fast";
        searchCalls = 0;
        deniedCalls = 0;
        seenToolCalls.clear();
        if (requested === "fast") pi.setThinkingLevel(ThinkingLevel.Low);
        if (requested === "deep") pi.setThinkingLevel(ThinkingLevel.High);
        ctx.ui.notify(`Reasoning mode: ${mode}`, "info");
        return;
      }
      if (requested === "continue") {
        const retryPrompt = currentPrompt.trim();
        if (!retryPrompt) {
          ctx.ui.notify("There is no previous prompt to retry in this session.", "warning");
          return;
        }
        fastTurn = false;
        continueOnce = true;
        searchCalls = 0;
        deniedCalls = 0;
        resetThinking();
        pi.setThinkingLevel(ThinkingLevel.High);
        ctx.ui.notify("Retrying the last request without fast-mode limits.", "info");
        pi.sendUserMessage(retryPrompt);
        return;
      }
      ctx.ui.notify("Usage: /effort auto|fast|deep|continue", "info");
    },
  });

  pi.on("before_agent_start", (event, ctx) => {
    ctx.ui.setStatus("effort-watchdog", undefined);
    currentPrompt = event.prompt;
    setupAllowed = /(?:install dependencies|set up (?:the )?(?:test|testing) environment|搭建.{0,8}(?:测试|环境)|安装依赖)/i.test(event.prompt);
    searchCalls = 0;
    deniedCalls = 0;
    seenToolCalls.clear();
    resetThinking();

    if (continueOnce) {
      continueOnce = false;
      fastTurn = false;
      pi.setThinkingLevel(ThinkingLevel.High);
    } else if (mode === "fast") {
      fastTurn = true;
      pi.setThinkingLevel(ThinkingLevel.Low);
    } else if (mode === "deep") {
      fastTurn = false;
      pi.setThinkingLevel(ThinkingLevel.High);
    } else if (isFastQuestion(event.prompt)) {
      fastTurn = true;
      pi.setThinkingLevel(ThinkingLevel.Low);
    } else {
      fastTurn = false;
      if (DEEP_TASK.test(event.prompt)) pi.setThinkingLevel(ThinkingLevel.High);
    }

    return { systemPrompt: [...event.systemPrompt, WORK_RULES] };
  });

  pi.on("tool_call", (event, ctx) => {
    clearThinkingTimer();

    const signature = `${event.toolName}:${JSON.stringify(event.input)}`;
    let blockReason: string | undefined;
    if (fastTurn && seenToolCalls.has(signature)) {
      blockReason = "Fast mode blocked an identical repeated tool call. Use the result already returned or ask the user.";
    } else {
      seenToolCalls.add(signature);
    }

    if (!blockReason && fastTurn && hasSearchCall(event)) {
      searchCalls += 1;
      if (searchCalls > FAST_SEARCH_LIMIT) {
        blockReason = `Fast mode search budget (${FAST_SEARCH_LIMIT}) reached. Run /effort continue to retry this request without the fast-mode limit.`;
      }
    }

    if (!blockReason && event.toolName === "bash" && !setupAllowed && SETUP_COMMAND.test(String(event.input.command ?? ""))) {
      blockReason = "Environment setup is blocked unless the user requested it. Explain what is missing and ask before installing dependencies or creating a test environment.";
    }

    if (blockReason) {
      if (fastTurn) {
        deniedCalls += 1;
        if (deniedCalls >= 2) {
          const reason = "Fast mode blocked two tool calls in a row and stopped this response. Use /effort continue to retry without fast-mode limits.";
          ctx.ui.setStatus("effort-watchdog", reason);
          ctx.ui.notify(reason, "warning");
          ctx.abort();
        }
      }
      return { block: true, reason: blockReason };
    }
    deniedCalls = 0;

    if (overlongCodeComment(event)) {
      return {
        block: true,
        reason: "The patch contains a code comment longer than 180 characters. Shorten it to the non-obvious intent, or remove it if it only narrates the code.",
      };
    }

    if (event.toolName === "write" || event.toolName === "edit") {
      return { additionalContext: "Keep comments concise; add them only to explain non-obvious intent. Do not add narration that repeats the code." };
    }
    return undefined;
  });

  pi.on("message_start", (event) => {
    if (event.message.role === "assistant") resetThinking();
  });

  pi.on("message_update", (event, ctx) => {
    if (!fastTurn || abortedThisMessage || event.message.role !== "assistant") return;
    const update = event.assistantMessageEvent;
    if (update.type === "thinking_end" || update.type === "text_start" || update.type === "toolcall_start") {
      clearThinkingTimer();
      return;
    }
    if (update.type !== "thinking_delta") return;

    thinkingChars += update.delta.length;
    thinkingBuffer = (thinkingBuffer + update.delta).slice(-4_000);
    const reversalCount = [...thinkingBuffer.matchAll(REVERSAL)].length;
    if (reversalCount >= 3) {
      stopFastTurn("Fast mode stopped a repeated self-reconsideration loop. Use /effort continue to retry this request without fast-mode limits.", ctx);
      return;
    }
    if (thinkingChars >= FAST_THINKING_CHAR_LIMIT) {
      stopFastTurn(`Fast mode stopped this response after ${FAST_THINKING_CHAR_LIMIT} thinking characters. Use /effort continue to retry this request without fast-mode limits.`, ctx);
      return;
    }
    if (!thinkingTimer) {
      thinkingTimer = setTimeout(() => {
        stopFastTurn(`Fast mode stopped thinking after ${Math.round(FAST_TIME_LIMIT_MS / 1000)} seconds. Use /effort continue to retry this request without fast-mode limits.`, ctx);
      }, FAST_TIME_LIMIT_MS);
    }
  });

  pi.on("message_end", (event) => {
    if (event.message.role !== "assistant") return;
    clearThinkingTimer();
  });
}
