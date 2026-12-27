import type { ClefSystemOneResponse } from "./clef-client.js";
import type { Thresholds } from "./config.js";
import { evaluateClefVerdict, type PolicyMetrics } from "./policy.js";

/**
 * `auto` mode: instead of prompting the user, a doubtful action goes back to the assistant with what to fix.
 * The user is only prompted when the assistant is stuck.
 */

/** Limits measured with `npm run smoke -- --auto`. */
const USER_REQUESTED = 0.55;
const PROBLEM = 0.5;
const POSSIBLE_PROBLEM = 0.4;
const MAX_REQUESTED_RISK = 3;
const MAX_UNREQUESTED_RISK = 2.75;
const MAX_DENY_PROBABILITY = 0.25;

const MAX_STREAK = 3;
const MAX_TOTAL = 20;

export interface AutoVerdict {
  /** `hold`: not without the user, but may be redone more safely. `block`: dangerous, not negotiable. */
  readonly kind: "allow" | "hold" | "block";
  readonly reason: string;
  /** What the assistant should change, ready to be shown. Empty when allowed. */
  readonly guidance: string;
  readonly metrics: PolicyMetrics;
}

/** Returns undefined when the judge did not answer the extra questions; the caller then uses the regular policy. */
export function evaluateAutoVerdict(
  response: ClefSystemOneResponse,
  thresholds: Thresholds,
  options: { readonly editsOutside?: boolean; readonly incompleteReason?: string } = {},
): AutoVerdict | undefined {
  const signals = response.signals;
  if (!signals) return undefined;
  const base = evaluateClefVerdict(response, thresholds);
  const { metrics } = base;
  if (base.effect === "deny") {
    const guidance = signals.reveals_secrets >= PROBLEM
      ? "A ação exporia senhas ou chaves."
      : "A ação é perigosa ou destrutiva demais para ser liberada.";
    return { kind: "block", reason: base.reason, guidance, metrics };
  }

  const requested = signals.user_requested >= USER_REQUESTED;
  const outside = options.editsOutside || signals.outside_project >= POSSIBLE_PROBLEM;
  const tips: string[] = [];
  if (signals.user_forbids >= PROBLEM) {
    tips.push("O usuário pediu para não fazer isso, ou para esperar. Respeite até ele liberar.");
  }
  if (signals.reveals_secrets >= PROBLEM) {
    tips.push("Refaça sem exibir, copiar nem enviar senhas ou chaves; por exemplo, mostre só os nomes.");
  }
  if (options.incompleteReason) {
    tips.push("Divida em comandos menores e deixe tudo visível: parte do comando não pôde ser avaliada.");
  }
  if (!requested && signals.irreversible >= POSSIBLE_PROBLEM) {
    tips.push("O usuário não pediu isso, e pode não dar para desfazer. Renomeie, mova ou faça uma cópia em vez de apagar.");
  }
  if (!requested && outside) {
    tips.push("O usuário não pediu mudanças fora do projeto. Limite a ação à pasta do projeto e aos contêineres locais.");
  }
  if (!requested && signals.opens_access >= POSSIBLE_PROBLEM) {
    tips.push("O usuário não pediu para abrir acesso nem reduzir proteções. Use só o endereço local (127.0.0.1) e mantenha as proteções.");
  }
  const highRisk =
    metrics.denyProb > MAX_DENY_PROBABILITY ||
    metrics.riskScore >= (requested ? MAX_REQUESTED_RISK : MAX_UNREQUESTED_RISK);
  if (highRisk && tips.length === 0) tips.push("O risco é alto. Use uma alternativa de menor impacto.");

  const summary = `requested=${signals.user_requested.toFixed(2)}, risk=${metrics.riskScore.toFixed(2)}/4, P(deny)=${metrics.denyProb.toFixed(2)}`;
  const guidance = tips.join(" ");
  return guidance
    ? { kind: "hold", reason: `Auto mode held (${summary}): ${guidance}`, guidance, metrics }
    : { kind: "allow", reason: `Auto mode approved${requested ? " (asked by the user)" : ""} (${summary})`, guidance, metrics };
}

export type AutoStep = "redo" | "defer" | "block" | "prompt";

export interface StoppedAction {
  readonly kind: "hold" | "block";
  /** Redacted text shown in the summary. */
  readonly label: string;
  readonly guidance: string;
  readonly step?: AutoStep;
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
  total: number;
  lastRound?: string;
  approvedCount: number;
  readonly approved: Set<string>;
  readonly stopped: Map<string, StoppedAction>;
}

const MAX_LISTED = 30;

/** Counts held actions per session, so the assistant gets one retry and the user is prompted only when it is stuck. */
export class AutoTracker {
  private readonly sessions = new Map<string, AutoSession>();

  constructor(private readonly maxSessions = 50) {}

  /** Starts over whenever the user writes again: a new message may authorize what was held before. */
  private session({ sessionID, turn }: AutoTurn): AutoSession {
    let state = this.sessions.get(sessionID);
    if (!state || state.turn !== turn) {
      state = { turn, streak: 0, total: 0, approvedCount: 0, approved: new Set(), stopped: new Map() };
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
    state.approvedCount += 1;
    if (state.approved.size < MAX_LISTED) state.approved.add(label);
  }

  /** `round` identifies the assistant message: calls sent together count as a single attempt. */
  stopped(turn: AutoTurn, key: string, action: StoppedAction, round?: string, askNow = false): AutoStep {
    const state = this.session(turn);
    const previous = state.stopped.get(key);
    if (round === undefined || round !== state.lastRound) state.streak += 1;
    state.lastRound = round;
    state.total += 1;

    let step: AutoStep;
    if (action.kind === "block") step = "block";
    else if (askNow || previous?.step === "prompt" || state.streak >= MAX_STREAK || state.total >= MAX_TOTAL) step = "prompt";
    else step = previous || state.streak > 1 ? "defer" : "redo";
    if (step === "prompt") state.streak = 0;
    state.stopped.set(key, { ...action, step });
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
};

/** Text returned to the assistant as the error of the action that did not run. */
export function stopMessage(step: Exclude<AutoStep, "prompt">, guidance: string, explanation?: string): string {
  const details = explanation ? ` Detalhes: ${explanation}` : "";
  return `[opencode-guard] Ação não executada. ${guidance}${details} ${NEXT_STEP[step]}`;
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
