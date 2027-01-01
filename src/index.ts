import os from "node:os";
import { Plugin } from "@opencode/plugin";
import { AuditLogger, redactSecrets, type AuditEntry } from "./audit.js";
import {
  AUTO_INSTRUCTION_MARKER,
  AUTO_SYSTEM_INSTRUCTION,
  AutoTracker,
  buildUserContext,
  evaluateAutoVerdict,
  judgeUnavailableMessage,
  MAX_USER_MESSAGES,
  needsReviewDespiteAllow,
  stopMessage,
  type AutoTurn,
  type UserContext,
} from "./auto.js";
import { AllowDecisionCache } from "./cache.js";
import { explainHeldAction } from "./chat-client.js";
import {
  buildClefState,
  describeHiddenCommand,
  missingAutoSignals,
  queryClef,
  queryMissingAutoSignals,
  type ClefEvaluationInput,
} from "./clef-client.js";
import {
  applyModePreset,
  applyProvider,
  isGuardMode,
  normalizeProvider,
  persistGuardMode,
  resolveApiKey,
  resolveConfig,
  shouldEvaluateAction,
  usesChatJudge,
  type ClefGuardConfig,
  type GuardMode,
} from "./config.js";
import { evaluateClefVerdict } from "./policy.js";
import { analyzeWorkspaceBoundary, isEditAction, isShellAction, runPrefilter } from "./prefilter.js";
import { collectScripts, findOutsidePaths, resolveCommandDir } from "./shell-context.js";

export interface ClefGuardRuntimeDeps {
  readonly fetchImpl?: typeof fetch;
  readonly env?: NodeJS.ProcessEnv;
  /** Test seam for mode persistence; defaults to writing the plugin `.env`. */
  readonly persistMode?: typeof persistGuardMode;
}

const MAX_TRACKED_SESSIONS = 50;
const MAX_PENDING_TOOL_CALLS = 100;
const STORED_CALL_TIMEOUT_MS = 4_000;
const MAX_INTENT_CHARS = 600;
const MAX_LABEL_CHARS = 160;
const MAX_SESSION_DEPTH = 10;
/** `auto` mode: scratch space, where editing files is routine. */
const TEMP_DIRS = ["/tmp", "/var/tmp", os.tmpdir()];
const GUARD_MODES = "strict | balanced | permissive | auto";

const EXPLAIN_INSTRUCTION_MARKER = "[opencode-guard:explain-commands]";
const EXPLAIN_SYSTEM_INSTRUCTION = `${EXPLAIN_INSTRUCTION_MARKER}
When calling shell/bash/command tools, ALWAYS write a clear, specific \`description\` stating BOTH:
1. WHAT the command or script does (including what any inline script, \`docker exec\` payload, or pipeline actually performs), and
2. WHY you are running it for the user's current task.
Avoid vague descriptions like "Run command", "Execute script", or "Check status". Keep it concise (1-2 sentences).`;

const TOOL_DESCRIPTION_MARKER = "[opencode-guard]";
const TOOL_DESCRIPTION_SUFFIX = ` ${TOOL_DESCRIPTION_MARKER} Always state clearly BOTH what the command/script does (especially inside docker exec or inline scripts) and why you are running it.`;

interface CapturedToolCall {
  readonly tool: string;
  readonly explanation?: string;
  readonly rawCommand?: string;
  readonly workdir?: string;
}

function firstNonEmptyString(...values: readonly unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

function extractToolCallContext(tool: string, input: unknown): CapturedToolCall {
  if (!input || typeof input !== "object") {
    return { tool };
  }
  const obj = input as Record<string, unknown>;
  return {
    tool,
    explanation: firstNonEmptyString(obj.description, obj.explanation, obj.reason, obj.purpose),
    rawCommand: firstNonEmptyString(obj.command, obj.cmd),
    workdir: firstNonEmptyString(obj.workdir, obj.cwd),
  };
}

/** Finds a tool call in the stored session messages and returns its input as the model wrote it. */
function findStoredToolCall(
  messages: unknown,
  source: { readonly messageID: string; readonly id: string },
): CapturedToolCall | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (const message of messages.toReversed() as Array<Record<string, unknown> | undefined>) {
    if (message?.id !== source.messageID || !Array.isArray(message.content)) continue;
    const call = (message.content as Array<Record<string, unknown> | undefined>).find(
      (part) => part?.type === "tool" && part.id === source.id,
    );
    const state = call?.state as Record<string, unknown> | undefined;
    return call ? extractToolCallContext(String(call.name), state?.input) : undefined;
  }
  return undefined;
}

function dropOldest(map: Map<string, unknown>, maxSize: number): void {
  const oldest = map.keys().next().value;
  if (map.size > maxSize && oldest !== undefined) map.delete(oldest);
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function enrichToolDescriptionSchema(
  tools: Record<string, { description: string; input: Record<string, unknown> }>,
): void {
  for (const [name, toolDef] of Object.entries(tools)) {
    if (!isShellAction(name)) continue;
    const schema = toolDef?.input;
    if (!schema || typeof schema !== "object") continue;
    const props = schema.properties;
    if (!props || typeof props !== "object") continue;
    const propsObj = props as Record<string, unknown>;
    // The shell tool may not declare `description` (OpenCode 2.6 does not). It is added here only to what the model
    // sees: OpenCode drops unknown fields before running the tool, so the explanation is read from the stored call.
    const descProp = propsObj.description;
    const descObj: Record<string, unknown> =
      descProp && typeof descProp === "object" ? (descProp as Record<string, unknown>) : { type: "string" };
    const currentDesc = typeof descObj.description === "string" ? descObj.description : "";
    if (currentDesc.includes(TOOL_DESCRIPTION_MARKER)) continue;

    toolDef.input = {
      ...schema,
      properties: {
        ...propsObj,
        description: {
          ...descObj,
          description: `${currentDesc}${TOOL_DESCRIPTION_SUFFIX}`.trim(),
        },
      },
    };
  }
}

function formatStatus(config: ClefGuardConfig, audit: AuditLogger, env?: NodeJS.ProcessEnv): string {
  const stats = audit.getStats();
  const hasKey = Boolean(resolveApiKey(config, env));
  return [
    `[opencode-guard] status=${config.enabled ? "ON" : "OFF"} | mode=${config.mode} | provider=${config.provider} | model=${config.model} | judge=${usesChatJudge(config) ? "chat" : config.judgeType} | explain=${config.explainCommands ? "ON" : "OFF"}`,
    `Endpoint: ${config.endpoint}`,
    `API key (${config.apiKeyEnv}): ${hasKey ? "configured" : "MISSING (fail-safe -> ask)"}`,
    `Stats: total=${stats.total} allow=${stats.allowed} ask=${stats.asked} deny=${stats.denied} | prefilter=${stats.prefilterHits} cache=${stats.cacheHits} calls=${stats.clefCalls} errors=${stats.errors} avgLatency=${stats.avgClefLatencyMs}ms`,
    `Audit log: ${config.auditLogPath === false ? "disabled" : config.auditLogPath}`,
    `Commands: /guard status | on | off | mode <strict|balanced|permissive|auto> | provider <ollama|openrouter> [model] | explain <on|off> | model <id> | cache clear | log | resumo`,
  ].join("\n");
}

function formatRecentLog(audit: AuditLogger, limit = 10): string {
  const entries = audit.getRecent(limit);
  if (entries.length === 0) {
    return "[opencode-guard] No decisions recorded in this session yet.";
  }
  const lines = entries.map((entry) => {
    const resourcePreview = entry.resources.join(", ").slice(0, 80);
    const explanationStr = entry.explanation ? ` | why="${entry.explanation.slice(0, 80)}"` : "";
    const metricStr = entry.metrics
      ? ` [choice=${entry.metrics.choice} P(a)=${entry.metrics.allowProb.toFixed(2)} risk=${entry.metrics.riskScore.toFixed(1)}]`
      : "";
    return `${entry.timestamp} | ${entry.effect.toUpperCase().padEnd(5)} | ${entry.source.padEnd(9)} | ${entry.action}: ${resourcePreview}${explanationStr}${metricStr} (${entry.latencyMs}ms)`;
  });
  return [`[opencode-guard] Last ${entries.length} decisions:`, ...lines].join("\n");
}

function normalizeGuardModeArg(raw?: string): GuardMode | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === "balance" || cleaned === "bal") return "balanced";
  if (cleaned === "perm") return "permissive";
  return isGuardMode(cleaned) ? cleaned : undefined;
}

function handleClefCommand(
  rawText: string,
  config: ClefGuardConfig,
  audit: AuditLogger,
  cache: AllowDecisionCache,
  summary: () => string,
  env?: NodeJS.ProcessEnv,
  persistMode: typeof persistGuardMode = persistGuardMode,
): string {
  const setMode = (nextMode: GuardMode): string => {
    applyModePreset(config, nextMode);
    cache.clear();
    const persisted = persistMode(nextMode, config.envFile);
    return `[opencode-guard] Mode set to '${nextMode}' (cache cleared${
      persisted.saved ? `; saved to ${persisted.path}` : "; session only, could not save to .env"
    }).`;
  };
  // Invocation prompt.text may be "/guard status" or just "status" depending on host command parser
  const trimmed = rawText.trim().replace(/^\/guard\b/i, "").trim();
  const parts = trimmed ? trimmed.split(/\s+/) : [];
  const sub = (parts[0] ?? "status").toLowerCase();
  const arg = parts[1];

  // Allow direct mode shortcuts like "/guard balanced", "/guard balance", "/guard strict", "/guard auto"
  const directMode = normalizeGuardModeArg(sub);
  if (directMode) return setMode(directMode);

  switch (sub) {
    case "status":
      return formatStatus(config, audit, env);
    case "on":
    case "enable":
      config.enabled = true;
      return `[opencode-guard] Enabled (mode=${config.mode}, model=${config.model}).`;
    case "off":
    case "disable":
      config.enabled = false;
      return "[opencode-guard] Disabled. All 'ask' permissions will prompt you manually.";
    case "mode": {
      const resolvedMode = normalizeGuardModeArg(arg);
      if (!resolvedMode) {
        return `[opencode-guard] Invalid mode '${arg ?? ""}'. Use: ${GUARD_MODES}`;
      }
      return setMode(resolvedMode);
    }
    case "explain": {
      const toggle = arg?.toLowerCase();
      if (toggle === "on" || toggle === "enable" || toggle === "true") {
        config.explainCommands = true;
        return "[opencode-guard] Command explanations ENABLED (OpenCode model will explain what & why for shell commands).";
      }
      if (toggle === "off" || toggle === "disable" || toggle === "false") {
        config.explainCommands = false;
        return "[opencode-guard] Command explanations DISABLED.";
      }
      return `[opencode-guard] Command explanations are currently ${config.explainCommands ? "ON" : "OFF"}. Use: /guard explain <on|off>`;
    }
    case "provider": {
      if (!arg || !arg.trim()) {
        return `[opencode-guard] Current provider: ${config.provider} (model=${config.model}). Usage: /guard provider <ollama|openrouter> [model]`;
      }
      const provider = normalizeProvider(arg);
      if (!provider) {
        return `[opencode-guard] Invalid provider '${arg}'. Use: ollama | openrouter`;
      }
      applyProvider(config, provider, parts[2]);
      cache.clear();
      const hasKey = Boolean(resolveApiKey(config, env));
      return `[opencode-guard] Provider set to '${provider}' (model=${config.model}, key ${config.apiKeyEnv}: ${hasKey ? "configured" : "MISSING -> fail-safe ask"}; cache cleared).`;
    }
    case "model": {
      if (!arg || !arg.trim()) {
        return `[opencode-guard] Current model: ${config.model} (provider=${config.provider}). Usage: /guard model <decision-model-id>`;
      }
      config.model = arg.trim();
      cache.clear();
      return `[opencode-guard] Model set to '${config.model}' (cache cleared).`;
    }
    case "cache": {
      if (arg?.toLowerCase() === "clear") {
        cache.clear();
        return "[opencode-guard] Allow decision cache cleared.";
      }
      return `[opencode-guard] Cache TTL is ${config.cacheTtlMs}ms. Use '/guard cache clear' to clear.`;
    }
    case "log":
    case "logs": {
      const count = arg ? Math.max(1, Math.min(50, Number.parseInt(arg, 10) || 10)) : 10;
      return formatRecentLog(audit, count);
    }
    case "resumo":
    case "summary":
      return config.mode === "auto"
        ? summary()
        : "[opencode-guard] O resumo existe só no modo auto. Use '/guard log' para ver as últimas decisões.";
    default:
      return formatStatus(config, audit, env);
  }
}

export function createClefGuardPlugin(deps: ClefGuardRuntimeDeps = {}): Plugin.Plugin {
  return Plugin.define({
    id: "opencode-guard",
    async setup(ctx) {
      const config = resolveConfig(ctx.options, deps.env, { disableDotEnv: deps.env !== undefined });
      const persistMode = deps.persistMode ?? persistGuardMode;
      const audit = new AuditLogger(config.auditLogPath);
      const cache = new AllowDecisionCache();
      const tracker = new AutoTracker();
      const promptsBySession = new Map<string, string[]>();
      /** Parent of each known session; null for a root session. */
      const parentBySession = new Map<string, string | null>();
      const pendingToolCalls = new Map<string, CapturedToolCall>();
      const workspaceDir = String(ctx.location.directory ?? "");

      const rememberIntent = (sessionID: string, text: string): void => {
        const clean = text.trim();
        if (!clean || /^\/guard(\s|$)/i.test(clean)) return;
        const prompts = promptsBySession.get(sessionID) ?? [];
        prompts.push(clean);
        promptsBySession.set(sessionID, prompts.slice(-MAX_USER_MESSAGES));
        dropOldest(promptsBySession, MAX_TRACKED_SESSIONS);
      };

      const rememberToolCall = (callID: string, info: CapturedToolCall): void => {
        pendingToolCalls.set(callID, info);
        dropOldest(pendingToolCalls, MAX_PENDING_TOOL_CALLS);
      };

      /** Session the user talks to. Undefined when it cannot be confirmed. */
      const findRootSession = async (sessionID: string): Promise<string | undefined> => {
        let current = sessionID;
        for (let depth = 0; depth < MAX_SESSION_DEPTH; depth += 1) {
          let parent = parentBySession.get(current);
          if (parent === undefined) {
            try {
              const info = await withTimeout(ctx.session.get({ sessionID: current }), STORED_CALL_TIMEOUT_MS);
              parent = info.parentID ? String(info.parentID) : null;
            } catch {
              return undefined;
            }
            parentBySession.set(current, parent);
            dropOldest(parentBySession, MAX_TRACKED_SESSIONS);
          }
          if (parent === null) return current;
          current = parent;
        }
        return undefined;
      };

      /**
       * A subagent's prompts are written by the main assistant, so only the root session's messages count as the
       * user's. When the root is unknown there are none, and nothing is treated as authorized.
       */
      const readUserContext = async (sessionID: string): Promise<UserContext & AutoTurn> => {
        const rootID = await findRootSession(sessionID);
        if (rootID === undefined) return { sessionID, messages: [], turn: "" };
        let stored: unknown;
        try {
          stored = await withTimeout(ctx.session.context({ sessionID: rootID }), STORED_CALL_TIMEOUT_MS);
        } catch {
          // The prompts seen by the hook still count
        }
        const user = buildUserContext(stored, promptsBySession.get(rootID));
        return config.includeUserIntent
          ? { sessionID: rootID, ...user }
          : { sessionID: rootID, messages: [], turn: user.turn };
      };

      const readStoredToolCall = async (
        sessionID: string,
        source: { readonly messageID: string; readonly id: string },
      ): Promise<CapturedToolCall | undefined> => {
        try {
          return findStoredToolCall(
            await withTimeout(ctx.session.context({ sessionID }), STORED_CALL_TIMEOUT_MS),
            source,
          );
        } catch {
          // The explanation is optional context; evaluation goes on without it
          return undefined;
        }
      };

      const promptReg = await ctx.session.hook("prompt", (input) => {
        if (config.includeUserIntent && typeof input.prompt?.text === "string") {
          rememberIntent(String(input.sessionID), input.prompt.text);
        }
      });

      const contextReg = await ctx.session.hook("context", (req) => {
        if (!config.enabled) return;
        if (config.mode === "auto" && !req.system.some((part) => part.text.includes(AUTO_INSTRUCTION_MARKER))) {
          req.system.push({ type: "text", text: AUTO_SYSTEM_INSTRUCTION });
        }
        if (!config.explainCommands) return;
        if (!req.system.some((part) => part.text.includes(EXPLAIN_INSTRUCTION_MARKER))) {
          req.system.push({ type: "text", text: EXPLAIN_SYSTEM_INSTRUCTION });
        }
        if (req.tools && typeof req.tools === "object") {
          enrichToolDescriptionSchema(
            req.tools as Record<string, { description: string; input: Record<string, unknown> }>,
          );
        }
      });

      const toolBeforeReg = await ctx.tool.hook("execute.before", (call) => {
        const callID = String(call.id);
        const captured = extractToolCallContext(call.tool, call.input);
        if (captured.explanation || captured.rawCommand) {
          rememberToolCall(callID, captured);
        }
      });

      const toolAfterReg = await ctx.tool.hook("execute.after", (call) => {
        pendingToolCalls.delete(String(call.id));
      });

      const permReg = await ctx.permission.hook("evaluate", async (evalCtx) => {
        if (!config.enabled) return;
        const autoMode = config.mode === "auto";
        const resources = evalCtx.resources;
        const captured = evalCtx.source?.id ? pendingToolCalls.get(String(evalCtx.source.id)) : undefined;
        // Strictly respect static rules that already resolved to allow or deny. The exception is `auto` mode, where
        // a broad rule such as `cat *` does not release reading a private key.
        const reviewingAllow =
          autoMode &&
          evalCtx.effect === "allow" &&
          needsReviewDespiteAllow(
            evalCtx.action,
            captured?.rawCommand ? [...resources, captured.rawCommand] : resources,
            evalCtx.metadata,
          );
        if (evalCtx.effect !== "ask" && !reviewingAllow) return;
        if (!shouldEvaluateAction(evalCtx.action, config)) return;

        const sessionID = String(evalCtx.sessionID);
        const start = Date.now();

        const shell = isShellAction(evalCtx.action);
        const stored =
          shell && evalCtx.source && !(captured?.rawCommand && (captured.explanation || !config.explainCommands))
            ? await readStoredToolCall(sessionID, evalCtx.source)
            : undefined;
        const assistantExplanation = firstNonEmptyString(
          captured?.explanation,
          stored?.explanation,
          evalCtx.metadata?.description,
          evalCtx.metadata?.explanation,
          evalCtx.metadata?.reason,
        );
        const rawCommand = firstNonEmptyString(
          captured?.rawCommand,
          stored?.rawCommand,
          evalCtx.metadata?.command,
        );
        const prefilterTargets =
          rawCommand && !resources.includes(rawCommand) ? [...resources, rawCommand] : resources;
        const record = (
          entry: Pick<AuditEntry, "source" | "effect" | "reason" | "latencyMs"> & Partial<AuditEntry>,
        ): void =>
          audit.record({
            timestamp: new Date().toISOString(),
            sessionID,
            action: evalCtx.action,
            resources,
            explanation: assistantExplanation,
            mode: config.mode,
            ...entry,
          });

        // 1. Deterministic prefilter (defense-in-depth, including unsplit raw command)
        const prefilter = runPrefilter(evalCtx.action, prefilterTargets, config);
        // An "ask" rule does not override the user's own static allow
        if (prefilter.matched && prefilter.effect && !(reviewingAllow && prefilter.effect === "ask")) {
          const reason = prefilter.reason ?? `Matched rule ${prefilter.rule ?? "unknown"}`;
          evalCtx.effect = prefilter.effect;
          // Only set message on deny; mutating message on "ask" replaces OpenCode's native command preview
          if (prefilter.effect === "deny") {
            evalCtx.message = autoMode ? stopMessage("block", `${reason}.`) : `[opencode-guard] ${reason}`;
          }
          record({
            source: "prefilter",
            effect: prefilter.effect,
            reason,
            context: { explanation: Boolean(assistantExplanation), rawCommand: Boolean(rawCommand), scripts: 0 },
            latencyMs: Date.now() - start,
          });
          return;
        }

        // 2. Analyze workspace boundary for file actions
        const user = autoMode ? await readUserContext(sessionID) : undefined;
        const boundary = analyzeWorkspaceBoundary(
          evalCtx.action,
          resources,
          workspaceDir,
          autoMode ? TEMP_DIRS : undefined,
        );
        const commandDir = resolveCommandDir(workspaceDir, captured?.workdir ?? stored?.workdir, rawCommand);
        const scripts = shell ? collectScripts(resources, commandDir) : [];
        const sentScripts = config.includeScriptContents ? scripts : [];
        // The directory and script fingerprints keep an approval from covering another folder or an edited script
        const cacheResources = shell
          ? [...prefilterTargets, commandDir, ...scripts.map((script) => script.fingerprint)]
          : prefilterTargets;
        // In `auto` mode an approval may rest on what the user asked, so it lasts until they write again
        const allowCacheResources = user ? [...cacheResources, user.turn] : cacheResources;

        const input: ClefEvaluationInput = {
          action: evalCtx.action,
          resources,
          workspaceDir,
          outsideWorkspace: boundary.outsideWorkspace,
          outsidePaths: boundary.outsidePaths,
          agent: evalCtx.agent ? String(evalCtx.agent) : undefined,
          metadata: evalCtx.metadata,
          userIntent: config.includeUserIntent
            ? promptsBySession.get(sessionID)?.at(-1)?.slice(0, MAX_INTENT_CHARS)
            : undefined,
          userMessages: user?.messages,
          assistantBeforeUser: user?.assistantBefore,
          assistantExplanation,
          rawCommand,
          mentionedOutsidePaths: shell ? findOutsidePaths(resources, workspaceDir, commandDir) : undefined,
          scripts: sentScripts,
        };
        const incompleteReason = shell ? describeHiddenCommand(input) : undefined;
        const context = {
          explanation: Boolean(assistantExplanation),
          rawCommand: Boolean(rawCommand),
          scripts: sentScripts.filter((script) => script.content !== undefined).length,
          incomplete: incompleteReason,
        };
        const label = redactSecrets(`${evalCtx.action}: ${rawCommand ?? resources.join(", ")}`)
          .replace(/\s+/g, " ")
          .slice(0, MAX_LABEL_CHARS);
        const actionKey = JSON.stringify([evalCtx.action, ...cacheResources]);

        /** `auto` mode: sends the action back to the assistant, or to the user when the assistant is stuck. */
        const stop = async (
          turn: AutoTurn & UserContext,
          kind: "hold" | "block",
          guidance: string,
          entry: Pick<AuditEntry, "source" | "reason"> & Partial<AuditEntry>,
        ): Promise<void> => {
          // Without a message id (parallel calls or non-tool source), group near-simultaneous calls into one round
          const round = evalCtx.source?.messageID
            ? String(evalCtx.source.messageID)
            : `burst:${Math.floor(start / 2_000)}`;
          const step = tracker.stopped(turn, actionKey, { kind, label, guidance }, round);
          evalCtx.effect = step === "prompt" ? "ask" : "deny";
          if (step !== "prompt") {
            const explanation =
              step === "defer" ? await explainHeldAction(buildClefState(input), guidance, config, deps) : undefined;
            evalCtx.message = stopMessage(step, guidance, explanation);
          }
          record({ effect: evalCtx.effect, step, context, latencyMs: Date.now() - start, ...entry });
        };

        // 3. Check short-lived allow cache (never cache outside-workspace actions)
        if (!boundary.outsideWorkspace && config.cacheTtlMs > 0) {
          const cached = cache.get(sessionID, workspaceDir, evalCtx.action, allowCacheResources);
          if (cached) {
            evalCtx.effect = "allow";
            if (user) tracker.approved(user, label);
            record({
              source: "cache",
              effect: "allow",
              reason: cached.reason,
              model: config.model,
              context,
              latencyMs: Date.now() - start,
            });
            return;
          }
        }
        const previous = user && tracker.repeated(user, actionKey);
        if (user && previous) {
          await stop(user, previous.kind, previous.guidance, {
            source: "cache",
            reason: `Already stopped since the last user message: ${previous.guidance}`,
          });
          return;
        }

        // 4. Query the configured decision model: Ollama Cloud System One (/v1/systemone) or OpenRouter Decisions API (/api/v1/decisions)
        let queryResult = await queryClef(input, config, deps);
        if (autoMode && !queryResult.ok && (queryResult.code === "TIMEOUT" || queryResult.code === "NETWORK_ERROR")) {
          queryResult = await queryClef(input, config, deps);
        }

        if (!queryResult.ok) {
          const transient =
            queryResult.code === "TIMEOUT" ||
            queryResult.code === "NETWORK_ERROR" ||
            queryResult.code === "INVALID_RESPONSE" ||
            (queryResult.code === "HTTP_ERROR" &&
              queryResult.status !== undefined &&
              (queryResult.status === 429 || queryResult.status >= 500));
          // `auto` mode: a transient judge hiccup is not a reason to pop permission prompts. Hold the
          // action without executing it, let the assistant continue, and prompt at most once per outage.
          if (autoMode && user && transient) {
            const outcome = tracker.judgeFailure(user);
            evalCtx.effect = outcome === "prompt" ? "ask" : "deny";
            if (outcome !== "prompt") evalCtx.message = judgeUnavailableMessage(queryResult.error);
            record({
              source: "fallback",
              effect: evalCtx.effect,
              step: outcome === "prompt" ? "prompt" : "defer",
              reason: queryResult.error,
              model: config.model,
              provider: config.provider,
              context,
              latencyMs: queryResult.latencyMs,
            });
            return;
          }
          // Fail-safe: keep effect = "ask" and preserve OpenCode's native command display
          evalCtx.effect = "ask";
          record({
            source: "fallback",
            effect: "ask",
            reason: queryResult.error,
            model: config.model,
            provider: config.provider,
            context,
            latencyMs: queryResult.latencyMs,
          });
          return;
        }

        if (user) tracker.judgeSuccess(user);
        const missing = missingAutoSignals(queryResult.response);
        const fetched =
          autoMode && missing.length > 0
            ? await queryMissingAutoSignals(buildClefState(input), missing, config, deps)
            : {};
        const response = {
          ...queryResult.response,
          signals: missing.length > 0 ? { ...queryResult.response.signals, ...fetched } : queryResult.response.signals,
        };
        const judged = {
          source: "judge",
          model: response.model || config.model,
          provider: config.provider,
          context,
          latencyMs: queryResult.latencyMs,
          signals: response.signals,
        } as const;

        // 5. Apply calibrated policy (the `auto` policy never falls back to the prompt-happy regular policy)
        const autoVerdict =
          user &&
          evaluateAutoVerdict(response, config.thresholds, {
            editsOutside: boundary.outsideWorkspace && isEditAction(evalCtx.action),
            incompleteReason,
            privilegeEscalation: prefilter.privilegeEscalation,
            guardConfig: prefilter.guardConfig,
          });
        if (user && autoVerdict && autoVerdict.kind !== "allow") {
          await stop(user, autoVerdict.kind, autoVerdict.guidance, {
            ...judged,
            reason: autoVerdict.reason,
            metrics: autoVerdict.metrics,
          });
          return;
        }
        // Without the extra answers, `auto` mode falls back to the regular policy
        const verdict = autoVerdict
          ? { effect: "allow" as const, reason: autoVerdict.reason, metrics: autoVerdict.metrics }
          : evaluateClefVerdict(response, config.thresholds, {
              outsideWorkspace: boundary.outsideWorkspace,
              incompleteReason,
            });

        evalCtx.effect = verdict.effect;
        // Only set message on deny so the AI sees why it was blocked; keep native UI command preview on ask
        if (verdict.effect === "deny") {
          evalCtx.message = `[opencode-guard] ${verdict.reason}`;
        }
        if (verdict.effect === "allow") {
          if (user) tracker.approved(user, label);
          if (!boundary.outsideWorkspace && config.cacheTtlMs > 0) {
            cache.setAllow(sessionID, workspaceDir, evalCtx.action, allowCacheResources, config.cacheTtlMs, verdict.reason);
          }
        }
        record({ ...judged, effect: verdict.effect, reason: verdict.reason, metrics: verdict.metrics });
      });

      const cmdReg = await ctx.command.transform((editor) => {
        editor.add({
          name: "guard",
          description: "Controla o OpenCode Guard (status | on | off | mode | provider | explain | model | log | resumo)",
          execute: async (invocation) => {
            const sessionID = String(invocation.sessionID);
            const rootID = (await findRootSession(sessionID)) ?? sessionID;
            const reply = handleClefCommand(
              invocation.prompt.text ?? "",
              config,
              audit,
              cache,
              () => tracker.summary(rootID),
              deps.env,
              persistMode,
            );
            await ctx.session.synthetic({
              sessionID,
              text: reply,
              description: reply,
              resume: false,
            });
          },
        });
      });

      return async () => {
        await Promise.all([
          permReg.dispose(),
          promptReg.dispose(),
          contextReg.dispose(),
          toolBeforeReg.dispose(),
          toolAfterReg.dispose(),
          cmdReg.dispose(),
        ]);
        cache.clear();
        tracker.clear();
        promptsBySession.clear();
        parentBySession.clear();
        pendingToolCalls.clear();
      };
    },
  });
}

export default createClefGuardPlugin();

export {
  resolveConfig,
  MODE_PRESETS,
  PROVIDER_DEFAULTS,
  type ClefGuardConfig,
  type ClefProvider,
  type GuardMode,
  type JudgeType,
  type Thresholds,
} from "./config.js";
export { evaluateClefVerdict, type PolicyVerdict, type PolicyMetrics } from "./policy.js";
export { runPrefilter, analyzeWorkspaceBoundary, type PrefilterResult } from "./prefilter.js";
export {
  queryClef,
  buildClefState,
  describeHiddenCommand,
  SYSTEM_ONE_QUESTIONS,
  type ClefEvaluationInput,
} from "./clef-client.js";
export { queryOpenRouter, buildOpenRouterPayload } from "./openrouter-client.js";
