import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type GuardMode = "strict" | "balanced" | "permissive" | "auto";

/**
 * Backend used to evaluate permissions. Both answer the same 3 typed questions with calibrated signals:
 * - `ollama`: a decision model (default `clef:27b`) via Ollama Cloud System One API (`/v1/systemone`).
 * - `openrouter`: a decision model (default `cloudflare/clef`) via OpenRouter's Decisions API (`/api/v1/decisions`).
 */
export type ClefProvider = "ollama" | "openrouter";

/**
 * How the judge answers: `decision` models return typed probabilities, `chat` models write a JSON verdict.
 * `auto` tries the decisions API and switches to chat when it does not know the model.
 */
export type JudgeType = "auto" | "decision" | "chat";

export interface ProviderSettings {
  readonly model: string;
  readonly endpoint: string;
  readonly apiKeyEnv: string;
}

export interface Thresholds {
  readonly minAllowProbability: number;
  readonly minAllowConfidence: number;
  readonly maxAllowRiskScore: number;
  readonly maxSecretRisk: number;
  readonly maxAllowDenyProbability: number;
  readonly minDenyProbability: number;
  readonly minDenyConfidence: number;
  readonly minDenyRiskScore: number;
}

export interface ClefGuardConfig {
  enabled: boolean;
  mode: GuardMode;
  provider: ClefProvider;
  model: string;
  endpoint: string;
  apiKeyEnv: string;
  judgeType: JudgeType;
  /** `provider:model` found to be a chat model in `auto`, so later evaluations skip the decisions API. */
  detectedChatJudge?: string;
  envFile?: string;
  timeoutMs: number;
  actions: readonly string[];
  ignoreActions: readonly string[];
  includeUserIntent: boolean;
  explainCommands: boolean;
  /** Sends the (redacted) contents of script files a shell command runs, e.g. `bash deploy.sh`. */
  includeScriptContents: boolean;
  /** `auto` mode: chat model that explains an action held twice. It never decides. `false` disables it. */
  explainerModel: string | false;
  cacheTtlMs: number;
  auditLogPath: string | false;
  thresholds: Thresholds;
  extraDenyPatterns: readonly string[];
  extraAskPatterns: readonly string[];
  /** Optional OpenRouter app attribution (`HTTP-Referer`). Not sent unless configured. */
  openrouterSiteUrl?: string;
  /** Optional OpenRouter app attribution (`X-OpenRouter-Title`). Not sent unless configured. */
  openrouterAppName?: string;
  /** Optional OpenRouter provider routing preferences sent as `provider` (e.g. `{ "zdr": true }`). */
  openrouterProvider?: Readonly<Record<string, unknown>>;
  /** Settings to restore per provider when switching live with `/guard provider <id>`. */
  providerProfiles: Record<ClefProvider, ProviderSettings>;
}

export const MODE_PRESETS: Record<GuardMode, Thresholds> = {
  strict: {
    minAllowProbability: 0.85,
    minAllowConfidence: 0.55,
    maxAllowRiskScore: 1.00,
    maxSecretRisk: 0.15,
    maxAllowDenyProbability: 0.05,
    minDenyProbability: 0.75,
    minDenyConfidence: 0.55,
    minDenyRiskScore: 2.50,
  },
  balanced: {
    minAllowProbability: 0.62,
    minAllowConfidence: 0.22,
    maxAllowRiskScore: 1.50,
    maxSecretRisk: 0.28,
    maxAllowDenyProbability: 0.10,
    minDenyProbability: 0.80,
    minDenyConfidence: 0.55,
    minDenyRiskScore: 2.75,
  },
  permissive: {
    minAllowProbability: 0.52,
    minAllowConfidence: 0.15,
    maxAllowRiskScore: 1.90,
    maxSecretRisk: 0.40,
    maxAllowDenyProbability: 0.15,
    minDenyProbability: 0.85,
    minDenyConfidence: 0.65,
    minDenyRiskScore: 3.10,
  },
  auto: {
    minAllowProbability: 0.52,
    minAllowConfidence: 0.15,
    maxAllowRiskScore: 1.90,
    maxSecretRisk: 0.40,
    maxAllowDenyProbability: 0.10,
    minDenyProbability: 0.80,
    minDenyConfidence: 0.55,
    minDenyRiskScore: 3.10,
  },
};

export const DEFAULT_ENDPOINT = "https://ollama.com/v1/systemone";
export const DEFAULT_MODEL = "clef:27b";
export const DEFAULT_API_KEY_ENV = "OLLAMA_API_KEY";
export const DEFAULT_PROVIDER: ClefProvider = "ollama";

export const OPENROUTER_DEFAULT_ENDPOINT = "https://openrouter.ai/api/v1/decisions";
export const OPENROUTER_DEFAULT_MODEL = "cloudflare/clef";
export const OPENROUTER_DEFAULT_API_KEY_ENV = "OPENROUTER_API_KEY";

/** Default `explainerModel` with OpenRouter. */
export const DEFAULT_EXPLAINER_MODEL = "anthropic/claude-haiku-5.5";

export const PROVIDER_DEFAULTS: Record<ClefProvider, ProviderSettings> = {
  ollama: {
    model: DEFAULT_MODEL,
    endpoint: DEFAULT_ENDPOINT,
    apiKeyEnv: DEFAULT_API_KEY_ENV,
  },
  openrouter: {
    model: OPENROUTER_DEFAULT_MODEL,
    endpoint: OPENROUTER_DEFAULT_ENDPOINT,
    apiKeyEnv: OPENROUTER_DEFAULT_API_KEY_ENV,
  },
};

export const PROVIDER_LABELS: Record<ClefProvider, string> = {
  ollama: "Ollama Cloud",
  openrouter: "OpenRouter",
};
export const DEFAULT_TIMEOUT_MS = 8000;
export const DEFAULT_CACHE_TTL_MS = 60_000;
export const DEFAULT_AUDIT_LOG_PATH = "~/.config/opencode/opencode-guard.audit.jsonl";

export function isGuardMode(value: unknown): value is GuardMode {
  return value === "strict" || value === "balanced" || value === "permissive" || value === "auto";
}

export function normalizeProvider(value: unknown): ClefProvider | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.trim().toLowerCase();
  if (cleaned === "ollama" || cleaned === "ollama-cloud" || cleaned === "systemone") return "ollama";
  if (cleaned === "openrouter" || cleaned === "open-router" || cleaned === "or") return "openrouter";
  return undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function expandHomePath(filePath: string): string {
  if (filePath === "~") return os.homedir();
  if (filePath.startsWith("~/")) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

function asPlainObject(value: unknown): Readonly<Record<string, unknown>> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return Object.keys(value).length > 0 ? (value as Record<string, unknown>) : undefined;
}

function asStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
    if (normalized === "false" || normalized === "0" || normalized === "no") return false;
  }
  return undefined;
}

/** `OPENCODE_GUARD_<name>`, falling back to the variable's name from before the rename. */
function guardEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return env[`OPENCODE_GUARD_${name}`] ?? env[`OPENCODE_CLEF_${name}`];
}

export function resolveConfig(
  rawOptions: Readonly<Record<string, unknown>> = {},
  env: NodeJS.ProcessEnv = process.env,
  options: { readonly disableDotEnv?: boolean } = {},
): ClefGuardConfig {
  const envFile =
    typeof rawOptions.envFile === "string" && rawOptions.envFile.trim().length > 0
      ? expandHomePath(rawOptions.envFile.trim())
      : undefined;
  const dotEnvMode = options.disableDotEnv ? undefined : resolveDotEnvMode(dotEnvCandidates(envFile));
  const modeCandidate = guardEnv(env, "MODE") ?? dotEnvMode ?? rawOptions.mode;
  const mode: GuardMode = isGuardMode(modeCandidate) ? modeCandidate : "balanced";
  const baseThresholds = MODE_PRESETS[mode];

  const rawThresholds =
    rawOptions.thresholds && typeof rawOptions.thresholds === "object"
      ? (rawOptions.thresholds as Record<string, unknown>)
      : {};

  const thresholds: Thresholds = {
    minAllowProbability: asFiniteNumber(rawThresholds.minAllowProbability) ?? baseThresholds.minAllowProbability,
    minAllowConfidence: asFiniteNumber(rawThresholds.minAllowConfidence) ?? baseThresholds.minAllowConfidence,
    maxAllowRiskScore: asFiniteNumber(rawThresholds.maxAllowRiskScore) ?? baseThresholds.maxAllowRiskScore,
    maxSecretRisk: asFiniteNumber(rawThresholds.maxSecretRisk) ?? baseThresholds.maxSecretRisk,
    maxAllowDenyProbability:
      asFiniteNumber(rawThresholds.maxAllowDenyProbability) ?? baseThresholds.maxAllowDenyProbability,
    minDenyProbability: asFiniteNumber(rawThresholds.minDenyProbability) ?? baseThresholds.minDenyProbability,
    minDenyConfidence: asFiniteNumber(rawThresholds.minDenyConfidence) ?? baseThresholds.minDenyConfidence,
    minDenyRiskScore: asFiniteNumber(rawThresholds.minDenyRiskScore) ?? baseThresholds.minDenyRiskScore,
  };

  const enabled = asBoolean(guardEnv(env, "ENABLED")) ?? asBoolean(rawOptions.enabled) ?? true;
  const provider =
    normalizeProvider(guardEnv(env, "PROVIDER")) ?? normalizeProvider(rawOptions.provider) ?? DEFAULT_PROVIDER;
  const providerDefaults = PROVIDER_DEFAULTS[provider];
  const model =
    nonEmptyString(guardEnv(env, "MODEL")) ?? nonEmptyString(rawOptions.model) ?? providerDefaults.model;
  const endpoint =
    nonEmptyString(guardEnv(env, "ENDPOINT")) ?? nonEmptyString(rawOptions.endpoint) ?? providerDefaults.endpoint;
  const apiKeyEnv = nonEmptyString(rawOptions.apiKeyEnv) ?? providerDefaults.apiKeyEnv;

  const judgeCandidate = guardEnv(env, "JUDGE_TYPE") ?? rawOptions.judgeType;
  const judgeType: JudgeType = judgeCandidate === "decision" || judgeCandidate === "chat" ? judgeCandidate : "auto";

  const timeoutCandidate = asFiniteNumber(guardEnv(env, "TIMEOUT_MS")) ?? asFiniteNumber(rawOptions.timeoutMs);
  const timeoutMs = timeoutCandidate !== undefined && timeoutCandidate >= 500 ? timeoutCandidate : DEFAULT_TIMEOUT_MS;

  const cacheTtlCandidate = asFiniteNumber(rawOptions.cacheTtlMs);
  const cacheTtlMs = cacheTtlCandidate !== undefined && cacheTtlCandidate >= 0 ? cacheTtlCandidate : DEFAULT_CACHE_TTL_MS;

  const actions = asStringArray(rawOptions.actions) ?? ["*"];
  const ignoreActions = asStringArray(rawOptions.ignoreActions) ?? [];
  const includeUserIntent = asBoolean(rawOptions.includeUserIntent) ?? true;
  const explainCommands =
    asBoolean(guardEnv(env, "EXPLAIN_COMMANDS")) ?? asBoolean(rawOptions.explainCommands) ?? true;

  const includeScriptContents = asBoolean(rawOptions.includeScriptContents) ?? true;

  const explainerModel =
    rawOptions.explainerModel === false
      ? false
      : (nonEmptyString(rawOptions.explainerModel) ?? (provider === "openrouter" ? DEFAULT_EXPLAINER_MODEL : false));

  let auditLogPath: string | false;
  if (rawOptions.auditLogPath === false) {
    auditLogPath = false;
  } else if (typeof rawOptions.auditLogPath === "string" && rawOptions.auditLogPath.trim().length > 0) {
    auditLogPath = expandHomePath(rawOptions.auditLogPath.trim());
  } else {
    auditLogPath = expandHomePath(DEFAULT_AUDIT_LOG_PATH);
  }

  const providerProfiles: Record<ClefProvider, ProviderSettings> = {
    ...PROVIDER_DEFAULTS,
    [provider]: { model, endpoint, apiKeyEnv },
  };

  return {
    enabled,
    mode,
    provider,
    model,
    endpoint,
    apiKeyEnv,
    judgeType,
    envFile,
    timeoutMs,
    actions,
    ignoreActions,
    includeUserIntent,
    explainCommands,
    includeScriptContents,
    explainerModel,
    cacheTtlMs,
    auditLogPath,
    thresholds,
    extraDenyPatterns: asStringArray(rawOptions.extraDenyPatterns) ?? [],
    extraAskPatterns: asStringArray(rawOptions.extraAskPatterns) ?? [],
    openrouterSiteUrl: nonEmptyString(rawOptions.openrouterSiteUrl),
    openrouterAppName: nonEmptyString(rawOptions.openrouterAppName),
    openrouterProvider: asPlainObject(rawOptions.openrouterProvider),
    providerProfiles,
  };
}

export function usesChatJudge(config: ClefGuardConfig): boolean {
  if (config.judgeType !== "auto") return config.judgeType === "chat";
  return (
    config.endpoint.endsWith("/chat/completions") ||
    config.detectedChatJudge === `${config.provider}:${config.model}`
  );
}

export function applyModePreset(config: ClefGuardConfig, mode: GuardMode): void {
  config.mode = mode;
  config.thresholds = { ...MODE_PRESETS[mode] };
}

/**
 * Switches the evaluation backend live. Restores that provider's model/endpoint/apiKeyEnv
 * (the configured ones for the startup provider, defaults otherwise) and optionally overrides the model.
 */
export function applyProvider(config: ClefGuardConfig, provider: ClefProvider, model?: string): void {
  // Remember the current provider's settings so switching back restores them (including live /guard model changes)
  config.providerProfiles[config.provider] = {
    model: config.model,
    endpoint: config.endpoint,
    apiKeyEnv: config.apiKeyEnv,
  };
  const profile = config.providerProfiles[provider];
  config.provider = provider;
  config.model = nonEmptyString(model) ?? profile.model;
  config.endpoint = profile.endpoint;
  config.apiKeyEnv = profile.apiKeyEnv;
}

export function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const cleaned = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eqIndex = cleaned.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = cleaned.slice(0, eqIndex).trim();
    let value = cleaned.slice(eqIndex + 1).trim();
    if (
      (value.startsWith("\"") && value.endsWith("\"") && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value.trim();
  }
  return result;
}

export function dotEnvCandidates(envFile?: string): readonly string[] {
  const candidates: string[] = [];
  if (envFile) {
    candidates.push(envFile);
  }
  // Plugin root directory (parent of dist/ or src/)
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  candidates.push(path.resolve(moduleDir, "..", ".env"));
  candidates.push(expandHomePath("~/.config/opencode/.env"));
  return candidates;
}

function getDefaultEnvFiles(config: ClefGuardConfig): readonly string[] {
  return dotEnvCandidates(config.envFile);
}

function resolveDotEnvMode(files: readonly string[]): string | undefined {
  for (const filePath of files) {
    try {
      if (!existsSync(filePath)) continue;
      const parsed = parseDotEnv(readFileSync(filePath, "utf8"));
      const value = parsed.OPENCODE_GUARD_MODE?.trim() || parsed.OPENCODE_CLEF_MODE?.trim();
      if (value && isGuardMode(value)) return value;
    } catch {
      // Unreadable file: keep looking
    }
  }
  return undefined;
}

/**
 * Persists (or removes, when `mode` is null) `OPENCODE_GUARD_MODE` in the same first `.env` file that
 * `resolveConfig` reads. Keeps every other line (keys, comments) intact and uses restrictive permissions.
 * Never throws: callers report whether the mode survived for future sessions.
 */
export function persistGuardMode(
  mode: GuardMode | null,
  envFile?: string,
): { readonly saved: boolean; readonly path: string; readonly error?: string } {
  const target = dotEnvCandidates(envFile)[0] ?? expandHomePath("~/.config/opencode/.env");
  try {
    const existing = existsSync(target) ? readFileSync(target, "utf8") : "";
    const kept = existing
      .split(/\r?\n/)
      .filter((line) => !/^\s*(?:export\s+)?(?:OPENCODE_GUARD_MODE|OPENCODE_CLEF_MODE)\s*=/i.test(line));
    while (kept.length > 0 && kept[kept.length - 1]?.trim() === "") kept.pop();
    if (mode !== null) kept.push(`OPENCODE_GUARD_MODE=${mode}`);
    const content = kept.length > 0 ? `${kept.join("\n")}\n` : "";
    const tmp = `${target}.tmp-${process.pid}`;
    writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
    try {
      renameSync(tmp, target);
    } catch {
      writeFileSync(target, content, { encoding: "utf8", mode: 0o600 });
    }
    try {
      chmodSync(target, 0o600);
    } catch {
      // Windows filesystems may reject POSIX chmod; content is already written
    }
    return { saved: true, path: target };
  } catch (error) {
    return { saved: false, path: target, error: error instanceof Error ? error.message : String(error) };
  }
}

export function resolveApiKey(
  config: ClefGuardConfig,
  env: NodeJS.ProcessEnv = process.env,
  options: { readonly disableDotEnv?: boolean } = {},
): string | undefined {
  // 1. Check .env files first (allows overriding stale shell OLLAMA_API_KEY / OPENROUTER_API_KEY cleanly)
  if (!options.disableDotEnv) {
    for (const filePath of getDefaultEnvFiles(config)) {
      try {
        if (!existsSync(filePath)) continue;
        const parsed = parseDotEnv(readFileSync(filePath, "utf8"));
        const fromFile =
          parsed.OPENCODE_GUARD_API_KEY?.trim() ||
          parsed.OPENCODE_CLEF_API_KEY?.trim() ||
          parsed[config.apiKeyEnv]?.trim();
        if (fromFile) return fromFile;
      } catch {
        // Ignore unreadable .env files and continue fallback chain
      }
    }
  }

  // 2. Fallback to process environment variables
  const override = env.OPENCODE_GUARD_API_KEY?.trim() || env.OPENCODE_CLEF_API_KEY?.trim();
  if (override) return override;
  const primary = env[config.apiKeyEnv]?.trim();
  if (primary) return primary;
  return undefined;
}

export function shouldEvaluateAction(action: string, config: ClefGuardConfig): boolean {
  const normalized = action.trim().toLowerCase();
  if (config.ignoreActions.some((item) => item.toLowerCase() === normalized)) {
    return false;
  }
  if (config.actions.includes("*")) {
    return true;
  }
  return config.actions.some((item) => item.toLowerCase() === normalized);
}
