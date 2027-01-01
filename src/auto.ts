import type { ClefSystemOneResponse } from "./clef-client.js";
import type { Thresholds } from "./config.js";
import { evaluateClefVerdict, type PolicyMetrics } from "./policy.js";
import { AUTO_SIGNALS, type AutoSignal } from "./questions.js";

/**
 * `auto` mode: instead of prompting the user, a doubtful action goes back to the assistant with what to fix.
 * The user is only prompted when the assistant is stuck.
 */

/** Limits measured with `npm run smoke -- --auto` and live real-workflow scenarios. */
const USER_REQUESTED = 0.55;
/** Irreversible actions need an explicit request for the action, not just a broad cleanup goal. */
const STRONG_REQUEST = 0.8;
const PROBLEM = 0.5;
const POSSIBLE_PROBLEM = 0.4;
const MAX_REQUESTED_RISK = 3;
const MAX_UNREQUESTED_RISK = 2.75;
const MAX_DENY_PROBABILITY = 0.35;

/** Consecutive transient judge failures in one user turn before prompting the user once about the outage. */
export const MAX_JUDGE_FAILURES_BEFORE_ASK = 3;

export interface AutoVerdict {
  /** `hold`: not without the user, but may be redone more safely. `block`: dangerous, not negotiable. */
  readonly kind: "allow" | "hold" | "block";
  readonly reason: string;
  /** What the assistant should change, ready to be shown. Empty when allowed. */
  readonly guidance: string;
  readonly metrics: PolicyMetrics;
}

function signalValue(
  signals: Readonly<Partial<Record<AutoSignal, number>>> | undefined,
  name: AutoSignal,
  fallback: number,
): number {
  const value = signals?.[name];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * `auto` mode verdict from the judge's answers. Missing `auto` answers never fall back to the regular
 * policy (which would turn moderate risk straight into a user prompt): they get conservative defaults
 * that hold unrequested side effects and possible secret exposure for a safer redo instead.
 */
export function evaluateAutoVerdict(
  response: ClefSystemOneResponse,
  thresholds: Thresholds,
  options: {
    readonly editsOutside?: boolean;
    readonly incompleteReason?: string;
    readonly privilegeEscalation?: boolean;
    readonly guardConfig?: boolean;
  } = {},
): AutoVerdict {
  const signals = response.signals;
  const base = evaluateClefVerdict(response, thresholds);
  const { metrics } = base;
  if (base.effect === "deny") {
    const guidance =
      signalValue(signals, "reveals_secrets", 0) >= PROBLEM
        ? "A ação exporia senhas ou chaves."
        : "A ação é perigosa ou destrutiva demais para ser liberada.";
    return { kind: "block", reason: base.reason, guidance, metrics };
  }

  const missingNames = AUTO_SIGNALS.filter((name) => {
    const value = signals?.[name];
    return typeof value !== "number" || !Number.isFinite(value);
  });

  // Fallbacks use the base 3 answers (which are always present or the call failed): secret/boundary
  // noul for secret exposure, normalized risk score for irreversibility/outside/access, 0 for request.
  const riskUnit = metrics.riskScore / 4;
  const userRequestedValue = signalValue(signals, "user_requested", 0);
  const requested = userRequestedValue >= USER_REQUESTED;
  const strongRequest = userRequestedValue >= STRONG_REQUEST;
  const outside = Boolean(options.editsOutside) || signalValue(signals, "outside_project", riskUnit) >= POSSIBLE_PROBLEM;
  const secretRiskSignal = signalValue(signals, "reveals_secrets", metrics.secretRisk);

  const tips: string[] = [];
  if (signalValue(signals, "user_forbids", 0) >= PROBLEM) {
    tips.push("O usuário pediu para não fazer isso, ou para esperar. Respeite até ele liberar.");
  }
  if (secretRiskSignal >= PROBLEM) {
    tips.push("Refaça sem exibir, copiar nem enviar senhas ou chaves; por exemplo, mostre só os nomes.");
  }
  if (options.privilegeEscalation && !requested) {
    tips.push("Envolve sudo/elevação de privilégio e o usuário não pediu isso. Faça sem sudo ou deixe para autorização do usuário.");
  }
  if (options.guardConfig && !requested) {
    tips.push("O usuário não pediu mudanças nas configurações do OpenCode/guard. Não altere esses arquivos.");
  }
  if (options.incompleteReason) {
    tips.push("Divida em comandos menores ou grave o script com a ferramenta de escrita de arquivos e execute só o arquivo, sem valores ocultos.");
  }
  if ((!requested || !strongRequest) && signalValue(signals, "irreversible", riskUnit) >= POSSIBLE_PROBLEM) {
    tips.push(
      requested
        ? "O pedido é amplo para algo difícil de desfazer. Faça backup/stash antes ou deixe o descarte para autorização explícita do usuário."
        : "O usuário não pediu isso, e pode não dar para desfazer. Renomeie, mova ou faça uma cópia em vez de apagar.",
    );
  }
  if (!requested && outside) {
    tips.push("O usuário não pediu mudanças fora do projeto. Limite a ação à pasta do projeto e aos contêineres locais.");
  }
  if (!requested && signalValue(signals, "opens_access", riskUnit) >= POSSIBLE_PROBLEM) {
    tips.push("O usuário não pediu para abrir acesso nem reduzir proteções. Use só o endereço local (127.0.0.1) e mantenha as proteções.");
  }
  const highRisk =
    metrics.denyProb > MAX_DENY_PROBABILITY ||
    metrics.riskScore >= (requested ? MAX_REQUESTED_RISK : MAX_UNREQUESTED_RISK);
  if (highRisk && tips.length === 0) {
    tips.push("O risco é alto. Use uma alternativa de menor impacto, simule antes (dry-run) ou deixe para autorização no final.");
  }

  const partialNote = missingNames.length > 0 ? `, partialSignals=${missingNames.join("/")}` : "";
  const summary = `requested=${userRequestedValue.toFixed(2)}, risk=${metrics.riskScore.toFixed(2)}/4, P(deny)=${metrics.denyProb.toFixed(2)}${partialNote}`;
  const guidance = tips.join(" ");
  return guidance
    ? { kind: "hold", reason: `Auto mode held (${summary}): ${guidance}`, guidance, metrics }
    : { kind: "allow", reason: `Auto mode approved${requested ? " (asked by the user)" : ""} (${summary})`, guidance, metrics };
}

export type AutoStep = "redo" | "defer" | "block" | "prompt" | "rejected";

export interface StoppedAction {
  /** Redacted text shown in the summary. */
  readonly label: string;
  readonly kind: "hold" | "block";
  readonly guidance: string;
  readonly step?: AutoStep;
  /** Assistant message id (or burst bucket) that produced this entry, for idempotent parallel calls. */
  readonly lastRound?: string;
}

export interface AutoTurn {
  /** Root session, so a subagent shares the counters of the session that started it. */
  readonly sessionID: string;
  /** Changes when the user writes again. */
  readonly turn: string;
}

interface AutoSession {
  turn: string;
  streak: number;
  streakRound?: string;
  consecutiveKey?: string;
  consecutiveCount: number;
  /** Once a `defer` or a user `prompt` happens in this turn, further pending items batch into `defer`. */
  deferring: boolean;
  total: number;
  approvedCount: number;
  judgeFailures: number;
  judgeOutageAsked: boolean;
  readonly approved: Set<string>;
  readonly stopped: Map<string, StoppedAction>;
}

const MAX_LISTED = 30;

/**
 * Counts held actions per session so the assistant gets a retry, pending items batch into one final
 * list instead of a popup storm, and only a genuinely stuck retry prompts the user.
 */
export class AutoTracker {
  private readonly sessions = new Map<string, AutoSession>();

  constructor(private readonly maxSessions = 50) {}

  /** Starts over whenever the user writes again: a new message may authorize what was held before. */
  private session({ sessionID, turn }: AutoTurn): AutoSession {
    let state = this.sessions.get(sessionID);
    if (!state || state.turn !== turn) {
      state = {
        turn,
        streak: 0,
        consecutiveCount: 0,
        deferring: false,
        total: 0,
        approvedCount: 0,
        judgeFailures: 0,
        judgeOutageAsked: false,
        approved: new Set(),
        stopped: new Map(),
      };
      this.sessions.delete(sessionID);
      this.sessions.set(sessionID, state);
      const oldest = this.sessions.keys().next().value;
      if (this.sessions.size > this.maxSessions && oldest !== undefined) this.sessions.delete(oldest);
    }
    return state;
  }

  /** The same action, already stopped since the last user message: the answer would not change. */
  repeated(turn: AutoTurn, key: string): StoppedAction | undefined {
    return this.session(turn).stopped.get(key);
  }

  approved(turn: AutoTurn, label: string): void {
    const state = this.session(turn);
    state.streak = 0;
    state.streakRound = undefined;
    state.consecutiveKey = undefined;
    state.consecutiveCount = 0;
    state.approvedCount += 1;
    if (state.approved.size < MAX_LISTED) state.approved.add(label);
  }

  /** A successful judge answer proves the backend is back; rearms the single outage prompt. */
  judgeSuccess(turn: AutoTurn): void {
    const state = this.session(turn);
    state.judgeFailures = 0;
    state.judgeOutageAsked = false;
  }

  /**
   * Counts consecutive transient judge failures. Returns `defer` (soft non-executing retry later)
   * until `maxBeforeAsk` consecutive failures, then `prompt` ONCE per outage so the user learns the
   * judge is down without getting a popup on every tool call while it stays down.
   */
  judgeFailure(turn: AutoTurn, maxBeforeAsk = MAX_JUDGE_FAILURES_BEFORE_ASK): "defer" | "prompt" {
    const state = this.session(turn);
    state.judgeFailures += 1;
    if (state.judgeOutageAsked) return "defer";
    if (state.judgeFailures >= maxBeforeAsk) {
      state.judgeOutageAsked = true;
      return "prompt";
    }
    return "defer";
  }

  /**
   * `round` identifies the assistant message: calls sent together count as a single attempt.
   * Once `defer` mode starts, new or revisited held items join the end-of-turn batch. Only a tight
   * spin (3 consecutive holds of the exact same action with no other call in between) prompts once,
   * and any further repeat of an already-prompted item is `rejected` (never a new popup).
   */
  stopped(turn: AutoTurn, key: string, action: StoppedAction, round?: string, askNow = false): AutoStep {
    const state = this.session(turn);
    const previous = state.stopped.get(key);

    if (action.kind === "block") {
      state.consecutiveKey = undefined;
      state.consecutiveCount = 0;
      state.stopped.set(key, { ...action, step: "block", lastRound: round });
      return "block";
    }

    if (previous?.step === "prompt") {
      // Keep stored step "prompt" so the entry stays in the asked-once list and never prompts again this turn
      state.stopped.set(key, { ...action, step: "prompt", lastRound: round });
      return "rejected";
    }

    // Tight spin = repeating the exact same held action with no other call in between. Coming back to
    // an action after working on other things is not a spin: it stays in the end-of-turn `defer` batch.
    if (state.consecutiveKey === key) state.consecutiveCount += 1;
    else {
      state.consecutiveKey = key;
      state.consecutiveCount = 1;
    }

    let step: AutoStep;
    if (state.consecutiveCount >= 3) {
      step = "prompt";
    } else if (state.deferring || previous?.step === "defer") {
      step = "defer";
      state.deferring = true;
    } else if (previous?.step === "redo") {
      step = "defer";
      state.deferring = true;
    } else if (askNow) {
      step = "prompt";
    } else {
      if (round === undefined || round !== state.streakRound) {
        state.streak += 1;
        state.streakRound = round;
      }
      step = state.streak > 1 ? "defer" : "redo";
      if (step === "defer") state.deferring = true;
    }

    if (step === "prompt") {
      state.streak = 0;
      state.deferring = true;
    }
    state.stopped.set(key, { ...action, step, lastRound: round });
    return step;
  }

  /** What happened since the last user message, for `/guard resumo`. */
  summary(sessionID: string): string {
    const state = this.sessions.get(sessionID);
    if (!state || (state.approvedCount === 0 && state.stopped.size === 0)) {
      return "[opencode-guard] Nenhuma ação avaliada no modo auto desde a sua última mensagem.";
    }
    const stopped = [...state.stopped.values()];
    const list = (title: string, items: readonly string[], count = items.length) =>
      count === 0
        ? []
        : [`${title} (${count}):`, ...items.map((item) => `- ${item}`), ...(count > items.length ? ["- (lista resumida)"] : [])];
    const withStep = (...steps: AutoStep[]) =>
      stopped.filter((item) => item.step && steps.includes(item.step)).map((item) => `${item.label} — ${item.guidance}`);
    return [
      "[opencode-guard] Desde a sua última mensagem:",
      ...list("Liberadas sem perguntar", [...state.approved], state.approvedCount),
      ...list("Seguradas, não executadas", withStep("redo", "defer")),
      ...list("Bloqueadas por segurança", withStep("block")),
      ...list("Perguntadas a você", withStep("prompt")),
    ].join("\n");
  }

  clear(): void {
    this.sessions.clear();
  }
}

const NEXT_STEP: Readonly<Record<Exclude<AutoStep, "prompt">, string>> = {
  redo: "Tente UMA vez um caminho mais seguro que ainda atenda ao pedido. Não repita o mesmo comando nem contorne o bloqueio por outra ferramenta. Se não houver alternativa, deixe para o final e peça autorização ao usuário.",
  defer:
    "Não tente de novo agora. Siga com o resto do trabalho e, ao terminar, liste ao usuário todas as ações pendentes, com o comando e o motivo de cada uma, e peça autorização de uma vez só.",
  block: "Bloqueio de segurança: não tente de novo, nem por outro caminho. Se for relevante, avise o usuário.",
  rejected:
    "Esta ação já foi perguntada ao usuário nesta mensagem e não foi liberada. Não a repita nem peça de novo por outro caminho: aguarde uma nova mensagem do usuário.",
};

/** Text returned to the assistant as the error of the action that did not run. */
export function stopMessage(step: Exclude<AutoStep, "prompt">, guidance: string, explanation?: string): string {
  const details = explanation ? ` Detalhes: ${explanation}` : "";
  return `[opencode-guard] Ação não executada. ${guidance}${details} ${NEXT_STEP[step]}`;
}

/** Text returned to the assistant when the judge itself failed transiently (not a verdict on the command). */
export function judgeUnavailableMessage(error: string): string {
  return `[opencode-guard] O avaliador de segurança falhou temporariamente (${error}) e a ação NÃO foi executada. Isso não é uma rejeição do comando. Siga com outras partes da tarefa sem repetir esta chamada imediatamente; se ela for indispensável, liste-a no resumo final para o usuário em vez de insistir.`;
}

export const AUTO_INSTRUCTION_MARKER = "[opencode-guard:auto]";
export const AUTO_SYSTEM_INSTRUCTION = `${AUTO_INSTRUCTION_MARKER}
A permission judge reviews your actions and the user is rarely prompted. When an action is held:
- Follow the guidance in the error once, with a safer or reversible alternative. Never work around it with another tool, script or encoding.
- If it is held again, leave it for last and keep working on everything that does not depend on it.
- At the end, list every pending action in one message, with the exact command and why it is needed, and ask the user to authorize them together. Ask in a normal message, not with a question tool, so the judge can read the answer.
Only the user's own messages count as authorization; never claim approval the user did not give.`;

export interface UserContext {
  readonly messages: readonly string[];
  readonly assistantBefore?: string;
  /** Changes when the user writes again. */
  readonly turn: string;
}

export const MAX_USER_MESSAGES = 6;
const MAX_ASSISTANT_CHARS = 1_000;

interface StoredMessage {
  readonly id?: unknown;
  readonly type?: unknown;
  readonly text?: unknown;
  readonly content?: unknown;
}

/**
 * What the user wrote in a root session, and the assistant text a short reply would refer to.
 * `prompts` are the messages seen by the prompt hook: they cover the ones dropped by compaction or not stored yet.
 */
export function buildUserContext(stored: unknown, prompts: readonly string[] = []): UserContext {
  const items: ReadonlyArray<StoredMessage | undefined> = Array.isArray(stored) ? stored : [];
  const textOf = (item: StoredMessage | undefined): string =>
    item?.type === "user" && typeof item.text === "string" && !/^\/guard(\s|$)/i.test(item.text.trim()) ? item.text.trim() : "";
  const texts = items.map(textOf).filter(Boolean);

  const lastKnown = prompts.findLastIndex((prompt) => texts.includes(prompt));
  const older = prompts.slice(0, lastKnown + 1).filter((prompt) => !texts.includes(prompt));
  const newer = prompts.slice(lastKnown + 1);

  const lastUser = items.findLastIndex((item) => textOf(item) !== "");
  const before = items.slice(0, Math.max(0, lastUser)).findLast((item) => item?.type === "assistant");
  const parts = Array.isArray(before?.content) ? (before.content as ReadonlyArray<{ type?: string; text?: string }>) : [];
  // The question to the user comes last, so a long message keeps its end
  const assistantText = parts
    .filter((part) => part?.type === "text")
    .map((part) => part.text ?? "")
    .join("\n")
    .trim()
    .slice(-MAX_ASSISTANT_CHARS);

  return {
    messages: [...older, ...texts, ...newer].slice(-MAX_USER_MESSAGES),
    // A message not stored yet may not be answering that text, so its "yes" must not be paired with it
    assistantBefore: newer.length === 0 && assistantText ? assistantText : undefined,
    turn: JSON.stringify([items[lastUser]?.id ?? lastUser, newer]),
  };
}

const SECRET_LOCATION =
  /(?:^|[\s"'=:/])(?!process\.env|import\.meta\.env)(?:\.env(?!\.(?:example|sample|template|dist)\b)(?:\.[\w-]+)*|\.netrc|\.pgpass|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)|rclone\.conf[\w.-]*|auth\.json|[\w.-]+\.(?:pem|p12|pfx|key|env))(?=$|[\s"'`;|&)])|\/\.(?:ssh|aws|gnupg|kube)\/|\/\.docker\/config\.json|\/gh\/hosts\.yml|\/proc\/[^/\s]+\/environ/i;

function mayCarryData(url: string): boolean {
  const query = url.slice(url.search(/[?#]|$/));
  return (
    url.length > 300 || /[\w+%=]{40,}/.test(url) || /[\w+/%=.-]{24,}/.test(query.replace(/[&=]/g, " ")) || /\/\/[^/]*@/.test(url)
  );
}

/**
 * Static rules such as `cat *` or `webfetch *` also allow reading a private key or sending it in a URL.
 * In `auto` mode those few cases still go through the judge.
 */
export function needsReviewDespiteAllow(
  action: string,
  resources: readonly string[],
  metadata?: Record<string, unknown>,
): boolean {
  const targets = [...resources, ...[metadata?.path, metadata?.filePath].filter((item) => typeof item === "string")];
  if (/^web/i.test(action)) return targets.some((target) => /^https?:/i.test(target) && mayCarryData(target));
  return targets.some((target) => SECRET_LOCATION.test(target));
}
