import { Plugin } from "@opencode/plugin";
import { AuditLogger } from "./audit.js";
import { AllowDecisionCache } from "./cache.js";
import { queryClef } from "./clef-client.js";
import {
  applyModePreset,
  applyProvider,
  isGuardMode,
  normalizeProvider,
  PROVIDER_DEFAULTS,
  resolveApiKey,
  resolveConfig,
  shouldEvaluateAction,
  type ClefGuardConfig,
} from "./config.js";
import { evaluateClefVerdict } from "./policy.js";
import { analyzeWorkspaceBoundary, runPrefilter } from "./prefilter.js";

export interface ClefGuardRuntimeDeps {
  readonly fetchImpl?: typeof fetch;
  readonly env?: NodeJS.ProcessEnv;
}

const MAX_TRACKED_SESSIONS = 50;
const MAX_PENDING_TOOL_CALLS = 100;

const EXPLAIN_INSTRUCTION_MARKER = "[clef-guard:explain-commands]";
const EXPLAIN_SYSTEM_INSTRUCTION = `${EXPLAIN_INSTRUCTION_MARKER}
When calling shell/bash/command tools, ALWAYS write a clear, specific \`description\` stating BOTH:
1. WHAT the command or script does (including what any inline script, \`docker exec\` payload, or pipeline actually performs), and
2. WHY you are running it for the user's current task.
Avoid vague descriptions like "Run command", "Execute script", or "Check status". Keep it concise (1-2 sentences).`;

const TOOL_DESCRIPTION_MARKER = "[clef-guard]";
const TOOL_DESCRIPTION_SUFFIX = ` ${TOOL_DESCRIPTION_MARKER} Always state clearly BOTH what the command/script does (especially inside docker exec or inline scripts) and why you are running it.`;

interface CapturedToolCall {
  readonly tool: string;
  readonly explanation?: string;
  readonly rawCommand?: string;
}

function isShellToolName(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return normalized === "shell" || normalized === "bash" || normalized === "command" || normalized === "exec";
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
  };
}

function enrichToolDescriptionSchema(
  tools: Record<string, { description: string; input: Record<string, unknown> }>,
): void {
  for (const [name, toolDef] of Object.entries(tools)) {
    if (!isShellToolName(name)) continue;
    const schema = toolDef?.input;
    if (!schema || typeof schema !== "object") continue;
    const props = schema.properties;
    if (!props || typeof props !== "object") continue;
    const propsObj = props as Record<string, unknown>;
    const descProp = propsObj.description;
    if (!descProp || typeof descProp !== "object") continue;
    const descObj = descProp as Record<string, unknown>;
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
    `[clef-guard] status=${config.enabled ? "ON" : "OFF"} | mode=${config.mode} | provider=${config.provider} | model=${config.model} | explain=${config.explainCommands ? "ON" : "OFF"}`,
    `Endpoint: ${config.endpoint}`,
    `API key (${config.apiKeyEnv}): ${hasKey ? "configured" : "MISSING (fail-safe -> ask)"}`,
    `Stats: total=${stats.total} allow=${stats.allowed} ask=${stats.asked} deny=${stats.denied} | prefilter=${stats.prefilterHits} cache=${stats.cacheHits} clef=${stats.clefCalls} errors=${stats.errors} avgLatency=${stats.avgClefLatencyMs}ms`,
    `Audit log: ${config.auditLogPath === false ? "disabled" : config.auditLogPath}`,
    `Commands: /clef status | on | off | mode <strict|balanced|permissive> | provider <ollama|openrouter> [model] | explain <on|off> | model <id> | cache clear | log`,
  ].join("\n");
}

function formatRecentLog(audit: AuditLogger, limit = 10): string {
  const entries = audit.getRecent(limit);
  if (entries.length === 0) {
    return "[clef-guard] No decisions recorded in this session yet.";
  }
  const lines = entries.map((entry) => {
    const resourcePreview = entry.resources.join(", ").slice(0, 80);
    const explanationStr = entry.explanation ? ` | why="${entry.explanation.slice(0, 80)}"` : "";
    const rationaleStr = entry.rationale ? ` | judge="${entry.rationale.slice(0, 80)}"` : "";
    const metricStr = entry.metrics
      ? ` [choice=${entry.metrics.choice} P(a)=${entry.metrics.allowProb.toFixed(2)} risk=${entry.metrics.riskScore.toFixed(1)}]`
      : "";
    return `${entry.timestamp} | ${entry.effect.toUpperCase().padEnd(5)} | ${entry.source.padEnd(9)} | ${entry.action}: ${resourcePreview}${explanationStr}${metricStr}${rationaleStr} (${entry.latencyMs}ms)`;
  });
  return [`[clef-guard] Last ${entries.length} decisions:`, ...lines].join("\n");
}

function normalizeGuardModeArg(raw?: string): "strict" | "balanced" | "permissive" | undefined {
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
  env?: NodeJS.ProcessEnv,
): string {
  // Invocation prompt.text may be "/clef status" or just "status" depending on host command parser
  const trimmed = rawText.trim().replace(/^\/clef\b/i, "").trim();
  const parts = trimmed ? trimmed.split(/\s+/) : [];
  const sub = (parts[0] ?? "status").toLowerCase();
  const arg = parts[1];

  // Allow direct mode shortcuts like "/clef balanced", "/clef balance", "/clef strict", "/clef permissive"
  const directMode = normalizeGuardModeArg(sub);
  if (directMode) {
    applyModePreset(config, directMode);
    cache.clear();
    return `[clef-guard] Mode set to '${directMode}' (cache cleared).`;
  }

  switch (sub) {
    case "status":
      return formatStatus(config, audit, env);
    case "on":
    case "enable":
      config.enabled = true;
      return `[clef-guard] Enabled (mode=${config.mode}, model=${config.model}).`;
    case "off":
    case "disable":
      config.enabled = false;
      return "[clef-guard] Disabled. All 'ask' permissions will prompt you manually.";
    case "mode": {
      const resolvedMode = normalizeGuardModeArg(arg);
      if (!resolvedMode) {
        return `[clef-guard] Invalid mode '${arg ?? ""}'. Use: strict | balanced | permissive`;
      }
      applyModePreset(config, resolvedMode);
      cache.clear();
      return `[clef-guard] Mode set to '${resolvedMode}' (cache cleared).`;
    }
    case "explain": {
      const toggle = arg?.toLowerCase();
      if (toggle === "on" || toggle === "enable" || toggle === "true") {
        config.explainCommands = true;
        return "[clef-guard] Command explanations ENABLED (OpenCode model will explain what & why for shell commands).";
      }
      if (toggle === "off" || toggle === "disable" || toggle === "false") {
        config.explainCommands = false;
        return "[clef-guard] Command explanations DISABLED.";
      }
      return `[clef-guard] Command explanations are currently ${config.explainCommands ? "ON" : "OFF"}. Use: /clef explain <on|off>`;
    }
    case "provider": {
      if (!arg || !arg.trim()) {
        return `[clef-guard] Current provider: ${config.provider} (model=${config.model}). Usage: /clef provider <ollama|openrouter> [model]`;
      }
      const provider = normalizeProvider(arg);
      if (!provider) {
        return `[clef-guard] Invalid provider '${arg}'. Use: ollama | openrouter`;
      }
      applyProvider(config, provider, parts[2]);
      cache.clear();
      const hasKey = Boolean(resolveApiKey(config, env));
      return `[clef-guard] Provider set to '${provider}' (model=${config.model}, key ${config.apiKeyEnv}: ${hasKey ? "configured" : "MISSING -> fail-safe ask"}; cache cleared).`;
    }
    case "model": {
      if (!arg || !arg.trim()) {
        const example = config.provider === "openrouter" ? PROVIDER_DEFAULTS.openrouter.model : "clef:27b|clef:cloud";
        return `[clef-guard] Current model: ${config.model} (provider=${config.provider}). Usage: /clef model <${example}>`;
      }
      config.model = arg.trim();
      cache.clear();
      return `[clef-guard] Model set to '${config.model}' (cache cleared).`;
    }
    case "cache": {
      if (arg?.toLowerCase() === "clear") {
        cache.clear();
        return "[clef-guard] Allow decision cache cleared.";
      }
      return `[clef-guard] Cache TTL is ${config.cacheTtlMs}ms. Use '/clef cache clear' to clear.`;
    }
    case "log":
    case "logs": {
      const count = arg ? Math.max(1, Math.min(50, Number.parseInt(arg, 10) || 10)) : 10;
      return formatRecentLog(audit, count);
    }
    default:
      return formatStatus(config, audit, env);
  }
}

export function createClefGuardPlugin(deps: ClefGuardRuntimeDeps = {}): Plugin.Plugin {
  return Plugin.define({
    id: "clef-guard",
    async setup(ctx) {
      const config = resolveConfig(ctx.options, deps.env);
      const audit = new AuditLogger(config.auditLogPath);
      const cache = new AllowDecisionCache();
      const latestIntentBySession = new Map<string, string>();
      const pendingToolCalls = new Map<string, CapturedToolCall>();
      const workspaceDir = String(ctx.location.directory ?? "");

      const rememberIntent = (sessionID: string, text: string): void => {
        const clean = text.trim();
        if (!clean || clean.startsWith("/clef")) return;
        if (latestIntentBySession.size >= MAX_TRACKED_SESSIONS && !latestIntentBySession.has(sessionID)) {
          const oldest = latestIntentBySession.keys().next().value;
          if (oldest !== undefined) latestIntentBySession.delete(oldest);
        }
        latestIntentBySession.set(sessionID, clean.slice(0, 600));
      };

      const rememberToolCall = (callID: string, info: CapturedToolCall): void => {
        if (pendingToolCalls.size >= MAX_PENDING_TOOL_CALLS && !pendingToolCalls.has(callID)) {
          const oldest = pendingToolCalls.keys().next().value;
          if (oldest !== undefined) pendingToolCalls.delete(oldest);
        }
        pendingToolCalls.set(callID, info);
      };

      const promptReg = await ctx.session.hook("prompt", (input) => {
        if (config.includeUserIntent && typeof input.prompt?.text === "string") {
          rememberIntent(String(input.sessionID), input.prompt.text);
        }
      });

      const contextReg = await ctx.session.hook("context", (req) => {
        if (!config.enabled || !config.explainCommands) return;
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
        // Strictly respect static rules that already resolved to allow or deny
        if (evalCtx.effect !== "ask") return;
        if (!shouldEvaluateAction(evalCtx.action, config)) return;

        const sessionID = String(evalCtx.sessionID);
        const resources = evalCtx.resources;
        const start = Date.now();

        const captured = evalCtx.source?.id ? pendingToolCalls.get(String(evalCtx.source.id)) : undefined;
        const assistantExplanation = firstNonEmptyString(
          captured?.explanation,
          evalCtx.metadata?.description,
          evalCtx.metadata?.explanation,
          evalCtx.metadata?.reason,
        );
        const rawCommand = firstNonEmptyString(captured?.rawCommand, evalCtx.metadata?.command);
        const prefilterTargets =
          rawCommand && !resources.includes(rawCommand) ? [...resources, rawCommand] : resources;

        // 1. Deterministic prefilter (defense-in-depth, including unsplit raw command)
        const prefilter = runPrefilter(evalCtx.action, prefilterTargets, config);
        if (prefilter.matched && prefilter.effect) {
          evalCtx.effect = prefilter.effect;
          // Only set message on deny; mutating message on "ask" replaces OpenCode's native command preview
          if (prefilter.effect === "deny" && prefilter.reason) {
            evalCtx.message = `[clef-guard] ${prefilter.reason}`;
          }
          audit.record({
            timestamp: new Date().toISOString(),
            sessionID,
            action: evalCtx.action,
            resources,
            explanation: assistantExplanation,
            source: "prefilter",
            effect: prefilter.effect,
            reason: prefilter.reason ?? `Matched rule ${prefilter.rule ?? "unknown"}`,
            latencyMs: Date.now() - start,
          });
          return;
        }

        // 2. Analyze workspace boundary for file actions
        const boundary = analyzeWorkspaceBoundary(evalCtx.action, resources, workspaceDir);
        const cacheResources = prefilterTargets;

        // 3. Check short-lived allow cache (never cache outside-workspace actions)
        if (!boundary.outsideWorkspace && config.cacheTtlMs > 0) {
          const cached = cache.get(sessionID, workspaceDir, evalCtx.action, cacheResources);
          if (cached) {
            evalCtx.effect = "allow";
            audit.record({
              timestamp: new Date().toISOString(),
              sessionID,
              action: evalCtx.action,
              resources,
              explanation: assistantExplanation,
              source: "cache",
              effect: "allow",
              reason: cached.reason,
              model: config.model,
              latencyMs: Date.now() - start,
            });
            return;
          }
        }

        // 4. Query the configured judge: Clef on Ollama Cloud (/v1/systemone) or an OpenRouter model
        const queryResult = await queryClef(
          {
            action: evalCtx.action,
            resources,
            workspaceDir,
            outsideWorkspace: boundary.outsideWorkspace,
            outsidePaths: boundary.outsidePaths,
            agent: evalCtx.agent ? String(evalCtx.agent) : undefined,
            metadata: evalCtx.metadata,
            userIntent: config.includeUserIntent ? latestIntentBySession.get(sessionID) : undefined,
            assistantExplanation,
            rawCommand,
          },
          config,
          deps,
        );

        if (!queryResult.ok) {
          // Fail-safe: keep effect = "ask" and preserve OpenCode's native command display
          evalCtx.effect = "ask";
          audit.record({
            timestamp: new Date().toISOString(),
            sessionID,
            action: evalCtx.action,
            resources,
            explanation: assistantExplanation,
            source: "fallback",
            effect: "ask",
            reason: queryResult.error,
            model: config.model,
            provider: config.provider,
            latencyMs: queryResult.latencyMs,
          });
          return;
        }

        // 5. Apply calibrated 3-level decision policy
        const verdict = evaluateClefVerdict(queryResult.response, config.thresholds, {
          outsideWorkspace: boundary.outsideWorkspace,
        });

        evalCtx.effect = verdict.effect;
        // Only set message on deny so the AI sees why it was blocked; keep native UI command preview on ask
        if (verdict.effect === "deny") {
          evalCtx.message = `[clef-guard] ${verdict.reason}`;
        }

        if (verdict.effect === "allow" && !boundary.outsideWorkspace && config.cacheTtlMs > 0) {
          cache.setAllow(sessionID, workspaceDir, evalCtx.action, cacheResources, config.cacheTtlMs, verdict.reason);
        }

        audit.record({
          timestamp: new Date().toISOString(),
          sessionID,
          action: evalCtx.action,
          resources,
          explanation: assistantExplanation,
          source: "clef",
          effect: verdict.effect,
          reason: verdict.reason,
          model: queryResult.response.model || config.model,
          provider: config.provider,
          rationale: queryResult.response.rationale,
          latencyMs: queryResult.latencyMs,
          metrics: verdict.metrics,
        });
      });

      const cmdReg = await ctx.command.transform((editor) => {
        editor.add({
          name: "clef",
          description: "Controla o Clef Auto-Guard (status | on | off | mode | provider | explain | model | log)",
          execute: async (invocation) => {
            const reply = handleClefCommand(
              invocation.prompt.text ?? "",
              config,
              audit,
              cache,
              deps.env,
            );
            await ctx.session.synthetic({
              sessionID: String(invocation.sessionID),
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
        latestIntentBySession.clear();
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
  type Thresholds,
} from "./config.js";
export { evaluateClefVerdict, type PolicyVerdict, type PolicyMetrics } from "./policy.js";
export { runPrefilter, analyzeWorkspaceBoundary, type PrefilterResult } from "./prefilter.js";
export { queryClef, buildClefState, SYSTEM_ONE_QUESTIONS, type ClefEvaluationInput } from "./clef-client.js";
export { queryOpenRouter, buildOpenRouterPayload, normalizeOpenRouterVerdict } from "./openrouter-client.js";
