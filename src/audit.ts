import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";

export type DecisionSource = "prefilter" | "cache" | "judge" | "fallback";

export interface AuditEntry {
  readonly timestamp: string;
  readonly sessionID: string;
  readonly action: string;
  readonly resources: readonly string[];
  readonly explanation?: string;
  readonly source: DecisionSource;
  readonly effect: "allow" | "ask" | "deny";
  readonly reason: string;
  readonly model?: string;
  readonly provider?: string;
  readonly mode?: string;
  /** `auto` mode: what happened to an action that was not approved. */
  readonly step?: "redo" | "defer" | "block" | "prompt" | "rejected";
  readonly signals?: Readonly<Record<string, number>>;
  /** What the decision model actually received, so gaps in its context show up in the log. */
  readonly context?: {
    readonly explanation: boolean;
    readonly rawCommand: boolean;
    readonly scripts: number;
    readonly incomplete?: string;
  };
  readonly latencyMs: number;
  readonly metrics?: {
    readonly choice: string;
    readonly allowProb: number;
    readonly askProb: number;
    readonly denyProb: number;
    readonly confidence: number;
    readonly riskScore: number;
    readonly secretRisk: number;
  };
}

export interface AuditStats {
  readonly total: number;
  readonly allowed: number;
  readonly asked: number;
  readonly denied: number;
  readonly cacheHits: number;
  readonly prefilterHits: number;
  readonly clefCalls: number;
  readonly errors: number;
  readonly avgClefLatencyMs: number;
}

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1[REDACTED]"],
  [/\b(sk-[A-Za-z0-9_-]{12,})\b/g, "[REDACTED_KEY]"],
  [/\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, "[REDACTED_TOKEN]"],
  [/\b(xox[baprs]-[A-Za-z0-9-]{10,})\b/g, "[REDACTED_TOKEN]"],
  [/\b(AKIA[0-9A-Z]{16})\b/g, "[REDACTED_AWS_KEY]"],
  [/\b(AIza[0-9A-Za-z_-]{30,})\b/g, "[REDACTED_GOOGLE_KEY]"],
];

export const SECRET_NAME_PATTERN = /(?:API_KEY|SECRET|PASSWORD|PASSWD|TOKEN|PRIVATE_KEY)$/i;

// Also covers prefixed names such as OLLAMA_API_KEY or GITHUB_TOKEN, and quoted JSON keys ("password": "...")
const SECRET_ASSIGNMENT_PATTERN =
  /(\b[A-Z0-9_]*(?:API_KEY|SECRET|PASSWORD|PASSWD|TOKEN|PRIVATE_KEY)["']?\s*[=:]\s*)("[^"\n]*"?|'[^'\n]*'?|[^\s"'`;]+)/gi;
const VARIABLE_REFERENCE = /^\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})$/;

/**
 * Redacts only the literal part of an assigned value. Whatever the shell would execute
 * (`TOKEN=$(cmd)`, `TOKEN=x|cmd`) stays visible, otherwise a secret-looking name could hide a command.
 */
function redactAssignedValue(
  raw: string,
  prefix: string,
  rest: string,
): { readonly text: string; readonly hidCode: boolean } {
  const quote = raw[0] === '"' || raw[0] === "'" ? raw[0] : "";
  const closing = quote && raw.length > 1 && raw.endsWith(quote) ? quote : "";
  const inner = raw.slice(quote.length, raw.length - closing.length);
  const activeAt =
    quote === "'" ? -1 : inner.search(quote === '"' ? /`|\$\(/ : /`|\$\(|[|&<>()]/);
  const literal = activeAt < 0 ? inner : inner.slice(0, activeAt);
  const active = activeAt < 0 ? "" : inner.slice(activeAt);
  if (literal === "" || VARIABLE_REFERENCE.test(literal)) return { text: raw, hidCode: false };
  const name = prefix.match(/([A-Za-z_][A-Za-z0-9_]*)["']?\s*[=:]\s*$/)?.[1];
  // A closed value like API_KEY="minha chave" is plain data, not a command. It only becomes code
  // when a later $VAR/${VAR} expands it unquoted (e.g. MY_TOKEN='rm -r x' && $MY_TOKEN).
  const expandedLater = name ? new RegExp(`\\$\\{?${name}(?![A-Za-z0-9_])`).test(rest) : false;
  const unclosedQuote = quote !== "" && closing === "";
  const hidCode = expandedLater || /[|&<>();`]/.test(literal) || (unclosedQuote && /\s/.test(literal));
  return {
    text: `${quote}[REDACTED]${active}${closing}`,
    hidCode,
  };
}

/** In `grep "^API_KEY=" file` the quote after `=` ends the string: what follows is not the value. */
const NAME_ONLY_QUOTE = /^["'](?=[\s)|;&]|$)/;

/** `hidCode` is true when a redacted value looks like it could contain a command rather than just a secret. */
export function redactSecretsDetailed(input: string): { readonly text: string; readonly hidCode: boolean } {
  let text = input;
  let hidCode = false;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  text = text.replace(SECRET_ASSIGNMENT_PATTERN, (match, prefix: string, value: string, offset: number, whole: string) => {
    if (NAME_ONLY_QUOTE.test(value) && prefix.endsWith("=") && /["']\^?$/.test(whole.slice(0, offset))) {
      const rest = redactSecretsDetailed(value.slice(1));
      hidCode ||= rest.hidCode;
      return prefix + value[0] + rest.text;
    }
    const restOfInput = whole.slice(offset + match.length);
    const redacted = redactAssignedValue(value, prefix, restOfInput);
    hidCode ||= redacted.hidCode;
    return prefix + redacted.text;
  });
  return { text, hidCode };
}

export function redactSecrets(input: string): string {
  return redactSecretsDetailed(input).text;
}

export class AuditLogger {
  private readonly logPath: string | false;
  private readonly maxRecent: number;
  private readonly recent: AuditEntry[] = [];
  private dirPrepared = false;

  private total = 0;
  private allowed = 0;
  private asked = 0;
  private denied = 0;
  private cacheHits = 0;
  private prefilterHits = 0;
  private clefCalls = 0;
  private errors = 0;
  private totalClefLatencyMs = 0;

  constructor(logPath: string | false, maxRecent = 50) {
    this.logPath = logPath;
    this.maxRecent = maxRecent;
  }

  record(entry: AuditEntry): void {
    const sanitized: AuditEntry = {
      ...entry,
      resources: entry.resources.map((r) => redactSecrets(r)),
      explanation: entry.explanation ? redactSecrets(entry.explanation) : undefined,
      reason: redactSecrets(entry.reason),
    };

    this.total += 1;
    if (sanitized.effect === "allow") this.allowed += 1;
    else if (sanitized.effect === "deny") this.denied += 1;
    else this.asked += 1;

    if (sanitized.source === "cache") this.cacheHits += 1;
    else if (sanitized.source === "prefilter") this.prefilterHits += 1;
    else if (sanitized.source === "judge") {
      this.clefCalls += 1;
      this.totalClefLatencyMs += sanitized.latencyMs;
    } else if (sanitized.source === "fallback") {
      this.errors += 1;
    }

    this.recent.push(sanitized);
    if (this.recent.length > this.maxRecent) {
      this.recent.shift();
    }

    if (this.logPath) {
      void this.appendToDisk(sanitized);
    }
  }

  getStats(): AuditStats {
    return {
      total: this.total,
      allowed: this.allowed,
      asked: this.asked,
      denied: this.denied,
      cacheHits: this.cacheHits,
      prefilterHits: this.prefilterHits,
      clefCalls: this.clefCalls,
      errors: this.errors,
      avgClefLatencyMs: this.clefCalls > 0 ? Math.round(this.totalClefLatencyMs / this.clefCalls) : 0,
    };
  }

  getRecent(limit = 10): readonly AuditEntry[] {
    return this.recent.slice(-limit);
  }

  private async appendToDisk(entry: AuditEntry): Promise<void> {
    if (!this.logPath) return;
    try {
      if (!this.dirPrepared) {
        await mkdir(path.dirname(this.logPath), { recursive: true });
        this.dirPrepared = true;
      }
      await appendFile(this.logPath, `${JSON.stringify(entry)}\n`, "utf8");
    } catch {
      // Never let audit disk failures disrupt OpenCode permission evaluation
    }
  }
}
