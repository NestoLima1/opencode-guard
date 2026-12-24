import { redactSecrets } from "./audit.js";
import { parseSystemOneResponse, type ClefQueryResult } from "./clef-client.js";
import type { ClefGuardConfig } from "./config.js";
import { questionsFor, SYSTEM_ONE_QUESTIONS } from "./questions.js";

/**
 * OpenRouter backend: OpenRouter's native **Decisions API** (`POST /api/v1/decisions`).
 *
 * Decision models (e.g. `cloudflare/clef`, the same Clef served by Ollama Cloud) receive the
 * evaluation `state` plus the 3 typed questions and answer in a single forward pass with calibrated
 * probabilities, exactly like Ollama Cloud System One. No chat model, prompt or JSON parsing involved:
 * the answers already come in the System One shape, so `policy.ts` and its thresholds apply unchanged.
 *
 * The TypeSafe-compatible `POST /api/v1/systemone` endpoint accepts the same body and returns the
 * same answers, so pointing `endpoint` at it also works.
 */

const MAX_ERROR_BODY_CHARS = 300;
const SIGNALS = Object.keys(SYSTEM_ONE_QUESTIONS) as readonly (keyof typeof SYSTEM_ONE_QUESTIONS)[];

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}...[truncated]`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** Request body for `POST /api/v1/decisions` (also valid for `/api/v1/systemone`). */
export function buildOpenRouterPayload(
  state: string,
  model: string,
  providerPreferences?: Readonly<Record<string, unknown>>,
  questions: Readonly<Record<string, unknown>> = SYSTEM_ONE_QUESTIONS,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    model,
    state,
    questions,
  };
  // Optional OpenRouter provider routing (e.g. { "zdr": true, "data_collection": "deny" })
  if (providerPreferences && Object.keys(providerPreferences).length > 0) {
    payload.provider = providerPreferences;
  }
  return payload;
}

export function buildOpenRouterHeaders(apiKey: string, config: ClefGuardConfig): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  // App attribution is opt-in only: nothing identifying is sent unless the user configures it
  if (config.openrouterSiteUrl) headers["HTTP-Referer"] = config.openrouterSiteUrl;
  if (config.openrouterAppName) {
    headers["X-OpenRouter-Title"] = config.openrouterAppName;
    headers["X-Title"] = config.openrouterAppName; // legacy name, still accepted
  }
  return headers;
}

/**
 * Explains why a Decisions response cannot be used, when the failure is specific to OpenRouter:
 * a refused question, or a decision model that omits the probabilities the policy needs.
 */
export function describeUnusableAnswers(body: Record<string, unknown>, model: string): string | undefined {
  const answers = asRecord(body.answers);
  if (!answers) return "OpenRouter Decisions response has no answers";

  const refused = SIGNALS.filter((key) => asRecord(answers[key])?.type === "refusal");
  if (refused.length > 0) {
    return `OpenRouter decision model ${model} refused to answer: ${refused.join(", ")}`;
  }

  const missing = SIGNALS.filter((key) => !asRecord(answers[key]));
  if (missing.length > 0) {
    return `OpenRouter Decisions response is missing answers: ${missing.join(", ")}`;
  }

  // The Decisions API allows choice answers without probabilities, but auto-allow/deny thresholds need them
  const decision = asRecord(answers.decision);
  if (decision?.type === "choice" && (!asRecord(decision.probabilities) || decision.confidence === undefined)) {
    return `OpenRouter decision model ${model} returned no probabilities/confidence for 'decision'; use a calibrated decision model such as cloudflare/clef`;
  }
  return undefined;
}

function httpErrorHint(status: number, model: string): string {
  if (status === 400 || status === 404) {
    return ` (is '${model}' a Decisions model? List them with GET https://openrouter.ai/api/v1/models?output_modalities=decisions — default: cloudflare/clef)`;
  }
  if (status === 401) return " (invalid OPENROUTER_API_KEY)";
  if (status === 402) return " (out of OpenRouter credits)";
  if (status === 429) return " (rate limited)";
  return "";
}

/** Reads the OpenRouter error body (`{"error":{"code","message"}}`), falling back to raw text. */
export async function readErrorMessage(res: Response): Promise<string> {
  let text = "";
  try {
    text = await res.text();
  } catch {
    return "";
  }
  try {
    const message = asRecord(asRecord(JSON.parse(text))?.error)?.message;
    if (typeof message === "string" && message.trim()) text = message.trim();
  } catch {
    // not JSON: keep raw text
  }
  return truncate(redactSecrets(text), MAX_ERROR_BODY_CHARS);
}

export async function queryOpenRouter(
  state: string,
  apiKey: string,
  config: ClefGuardConfig,
  deps: { readonly fetchImpl?: typeof fetch; readonly startedAt?: number } = {},
): Promise<ClefQueryResult> {
  const start = deps.startedAt ?? Date.now();
  const fetchFn = deps.fetchImpl ?? globalThis.fetch;

  try {
    const res = await fetchFn(config.endpoint, {
      method: "POST",
      headers: buildOpenRouterHeaders(apiKey, config),
      body: JSON.stringify(buildOpenRouterPayload(state, config.model, config.openrouterProvider, questionsFor(config.mode))),
      signal: AbortSignal.timeout(config.timeoutMs),
    });

    if (!res.ok) {
      const message = await readErrorMessage(res);
      return {
        ok: false,
        code: "HTTP_ERROR",
        status: res.status,
        error: `OpenRouter Decisions API returned HTTP ${res.status}${message ? `: ${message}` : ""}${httpErrorHint(res.status, config.model)}`,
        latencyMs: Date.now() - start,
      };
    }

    const json: unknown = await res.json();
    const latencyMs = Date.now() - start;
    const body = asRecord(json);
    if (!body) {
      return { ok: false, code: "INVALID_RESPONSE", error: "OpenRouter returned a non-object response", latencyMs };
    }

    const apiError = asRecord(body.error);
    if (apiError) {
      const message = typeof apiError.message === "string" ? apiError.message : "unknown error";
      return {
        ok: false,
        code: "INVALID_RESPONSE",
        error: `OpenRouter error: ${truncate(redactSecrets(message), MAX_ERROR_BODY_CHARS)}`,
        latencyMs,
      };
    }

    const model = typeof body.model === "string" && body.model ? body.model : config.model;
    const unusable = describeUnusableAnswers(body, model);
    const parsed = unusable ? undefined : parseSystemOneResponse({ ...body, model });
    if (!parsed) {
      return {
        ok: false,
        code: "INVALID_RESPONSE",
        error: unusable ?? `Unexpected Decisions response schema from OpenRouter model ${model}`,
        latencyMs,
      };
    }

    return { ok: true, response: parsed, latencyMs };
  } catch (error) {
    const latencyMs = Date.now() - start;
    const isTimeout =
      error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return {
      ok: false,
      code: isTimeout ? "TIMEOUT" : "NETWORK_ERROR",
      error: isTimeout
        ? `OpenRouter evaluation timed out after ${config.timeoutMs}ms`
        : `Network error calling OpenRouter: ${error instanceof Error ? error.message : String(error)}`,
      latencyMs,
    };
  }
}
