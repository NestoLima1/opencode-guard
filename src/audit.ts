import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";

export type DecisionSource = "prefilter" | "cache" | "clef" | "fallback";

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
  /** Free-text justification returned by chat-model backends (e.g. OpenRouter). */
  readonly rationale?: string;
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
  [
    // Also covers prefixed names such as OLLAMA_API_KEY, OPENROUTER_API_KEY or GITHUB_TOKEN
    /(\b[A-Z0-9_]*(?:API_KEY|SECRET|PASSWORD|PASSWD|TOKEN|PRIVATE_KEY)\s*[=:]\s*["']?)([^\s"'`;]+)/gi,
    "$1[REDACTED]",
  ],
];

export function redactSecrets(input: string): string {
  let out = input;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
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
      rationale: entry.rationale ? redactSecrets(entry.rationale) : undefined,
    };

    this.total += 1;
    if (sanitized.effect === "allow") this.allowed += 1;
    else if (sanitized.effect === "deny") this.denied += 1;
    else this.asked += 1;

    if (sanitized.source === "cache") this.cacheHits += 1;
    else if (sanitized.source === "prefilter") this.prefilterHits += 1;
    else if (sanitized.source === "clef") {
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
