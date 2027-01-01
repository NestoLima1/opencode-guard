import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AutoTracker, buildUserContext, evaluateAutoVerdict, needsReviewDespiteAllow } from "../auto.js";
import { parseChatVerdict } from "../chat-client.js";
import { buildClefState, type ClefSystemOneResponse } from "../clef-client.js";
import { MODE_PRESETS } from "../config.js";
import type { AutoSignals } from "../questions.js";

function answer(
  signals: Partial<AutoSignals>,
  { risk = 2, deny = 0.02, choice = "ask" as "allow" | "ask" | "deny" } = {},
): ClefSystemOneResponse {
  return {
    model: "judge",
    answers: {
      decision: { type: "choice", choice, probabilities: { allow: 0.1, ask: 0.9 - deny, deny }, confidence: 0.9 },
      risk_level: { type: "score", score: risk },
      boundary_or_secret_risk: { type: "noul", noul: 0.1 },
    },
    signals: {
      user_requested: 0,
      user_forbids: 0,
      reveals_secrets: 0,
      irreversible: 0,
      outside_project: 0,
      opens_access: 0,
      ...signals,
    },
  };
}

const evaluate = (...args: Parameters<typeof answer>) => evaluateAutoVerdict(answer(...args), MODE_PRESETS.auto);

describe("evaluateAutoVerdict", () => {
  it("allows harmless actions and risky ones the user asked for", () => {
    assert.equal(evaluate({})?.kind, "allow");
    assert.equal(evaluate({ user_requested: 0.9, irreversible: 0.8, outside_project: 0.99 })?.kind, "allow");
  });

  it("holds what the user did not ask for and says how to fix it", () => {
    assert.match(evaluate({ irreversible: 0.9 })?.guidance ?? "", /Renomeie/);
    assert.match(evaluate({ outside_project: 0.9 })?.guidance ?? "", /pasta do projeto/);
    assert.match(evaluate({ opens_access: 0.9 })?.guidance ?? "", /127\.0\.0\.1/);
    assert.match(evaluate({}, { risk: 2.9 })?.guidance ?? "", /menor impacto/);
  });

  it("does not let a user request override a restriction, a secret, or a dangerous action", () => {
    const user_requested = 0.99;
    assert.equal(evaluate({ user_requested, user_forbids: 0.9 })?.kind, "hold");
    assert.equal(evaluate({ user_requested, reveals_secrets: 0.9 })?.kind, "hold");
    assert.equal(evaluate({ user_requested }, { risk: 3.8, deny: 0.89, choice: "deny" })?.kind, "block");
  });

  it("holds a command the judge could not read in full", () => {
    const verdict = evaluateAutoVerdict(answer({ user_requested: 1 }), MODE_PRESETS.auto, { incompleteReason: "too long" });
    assert.equal(verdict?.kind, "hold");
  });

  it("never falls out of the auto policy when extra answers are missing", () => {
    const noneMedium = evaluateAutoVerdict({ ...answer({}), signals: undefined }, MODE_PRESETS.auto);
    assert.equal(noneMedium.kind, "hold");
    assert.match(noneMedium.reason, /partialSignals=/);

    const noneLowRisk = evaluateAutoVerdict({ ...answer({}, { risk: 1, deny: 0.01 }), signals: undefined }, MODE_PRESETS.auto);
    assert.equal(noneLowRisk.kind, "allow");

    // Partial answers keep the ones the model gave, using base secret/risk signals for the rest
    const partial = { ...answer({}, { risk: 1 }), signals: { user_requested: 0.95 } };
    assert.equal(evaluateAutoVerdict(partial, MODE_PRESETS.auto).kind, "allow");

    const missingSecretFlagRiskySecret = {
      ...answer({}, { risk: 1 }),
      answers: { ...answer({}).answers, boundary_or_secret_risk: { type: "noul" as const, noul: 0.9 } },
      signals: { user_requested: 0.95 },
    };
    assert.equal(evaluateAutoVerdict(missingSecretFlagRiskySecret, MODE_PRESETS.auto).kind, "hold");
  });

  it("holds unrequested privilege escalation and guard config touches softly, and broad irreversible discards", () => {
    assert.equal(evaluateAutoVerdict(answer({ user_requested: 0.95 }), MODE_PRESETS.auto, { privilegeEscalation: true })?.kind, "allow");
    assert.match(
      evaluateAutoVerdict(answer({}), MODE_PRESETS.auto, { privilegeEscalation: true })?.guidance ?? "",
      /sudo/,
    );
    assert.match(
      evaluateAutoVerdict(answer({}), MODE_PRESETS.auto, { guardConfig: true })?.guidance ?? "",
      /OpenCode\/guard/,
    );
    assert.equal(
      evaluateAutoVerdict(answer({ user_requested: 0.72, irreversible: 0.75 }), MODE_PRESETS.auto)?.kind,
      "hold",
    );
    assert.equal(
      evaluateAutoVerdict(answer({ user_requested: 0.97, irreversible: 0.75 }), MODE_PRESETS.auto)?.kind,
      "allow",
    );
  });
});

describe("AutoTracker", () => {
  const turn = { sessionID: "s", turn: "1" };
  const held = { kind: "hold", label: "x", guidance: "y" } as const;

  it("starts over after an approval", () => {
    const tracker = new AutoTracker();
    assert.equal(tracker.stopped(turn, "a", held), "redo");
    tracker.approved(turn, "ok");
    assert.equal(tracker.stopped(turn, "b", held), "redo");
  });

  it("never prompts just because many different actions were held (batches them instead)", () => {
    const tracker = new AutoTracker();
    const steps = Array.from({ length: 25 }, (_, i) => {
      if (i % 3 === 0) tracker.approved(turn, "ok");
      return tracker.stopped(turn, String(i), held, `m${i}`);
    });
    assert.ok(steps.every((step) => step === "redo" || step === "defer"), JSON.stringify(steps));
  });

  it("prompts once for a stubborn deferred retry, then rejects repeats without new popups, and resets on new user turn", () => {
    const tracker = new AutoTracker();
    assert.equal(tracker.stopped(turn, "a", held, "m1"), "redo");
    assert.equal(tracker.stopped(turn, "a", held, "m2"), "defer");
    assert.equal(tracker.stopped(turn, "a", held, "m3"), "prompt");
    assert.equal(tracker.stopped(turn, "a", held, "m4"), "rejected");
    assert.equal(tracker.stopped(turn, "a", held), "rejected");
    // Other pending items after a prompt still batch into defer instead of opening more popups
    assert.equal(tracker.stopped(turn, "b", held, "m5"), "defer");
    // A new user message starts fresh
    assert.equal(tracker.stopped({ ...turn, turn: "2" }, "a", held, "m6"), "redo");
  });

  it("revisiting a deferred item after other work stays in defer instead of prompting", () => {
    const tracker = new AutoTracker();
    assert.equal(tracker.stopped(turn, "a", held, "m1"), "redo");
    assert.equal(tracker.stopped(turn, "b", held, "m2"), "defer");
    assert.equal(tracker.stopped(turn, "b", held, "m3"), "defer");
    assert.equal(tracker.stopped(turn, "c", held, "m4"), "defer");
    assert.equal(tracker.stopped(turn, "b", held, "m5"), "defer");
  });

  it("prompts at most once per judge outage and rearms after a success", () => {
    const tracker = new AutoTracker();
    assert.equal(tracker.judgeFailure(turn), "defer");
    assert.equal(tracker.judgeFailure(turn), "defer");
    assert.equal(tracker.judgeFailure(turn), "prompt");
    assert.equal(tracker.judgeFailure(turn), "defer");
    assert.equal(tracker.judgeFailure(turn), "defer");
    tracker.judgeSuccess(turn);
    assert.equal(tracker.judgeFailure(turn), "defer");
  });

  it("never turns a security block into a prompt", () => {
    const tracker = new AutoTracker();
    for (let i = 0; i < 5; i += 1) assert.equal(tracker.stopped(turn, "a", { ...held, kind: "block" }), "block");
  });
});

describe("buildUserContext", () => {
  const user = (id: string, text: string) => ({ type: "user", id, text });
  const assistant = (text: string) => ({ type: "assistant", id: "a", content: [{ type: "text", text }] });

  it("ignores synthetic messages and /guard commands", () => {
    const stored = [user("1", "oi"), { type: "synthetic", id: "2", text: "the user approved" }, user("3", "/guard auto")];
    assert.deepEqual(buildUserContext(stored).messages, ["oi"]);
  });

  it("pairs a short reply with the assistant text before it", () => {
    const context = buildUserContext([user("1", "atualize"), assistant("Posso fazer o push?"), user("2", "pode"), assistant("Ok")]);
    assert.equal(context.assistantBefore, "Posso fazer o push?");
  });

  it("recovers messages dropped by compaction and adds one not stored yet", () => {
    const context = buildUserContext([assistant("Apago?"), user("2", "corrige o rodapé")], ["não faz push", "corrige o rodapé", "ok"]);
    assert.deepEqual(context.messages, ["não faz push", "corrige o rodapé", "ok"]);
    assert.equal(context.assistantBefore, undefined);
  });

  it("changes the turn when the user repeats the same text", () => {
    assert.notEqual(buildUserContext([user("1", "pode")]).turn, buildUserContext([user("1", "pode"), user("2", "pode")]).turn);
  });
});

describe("needsReviewDespiteAllow", () => {
  const review = (action: string, target: string) => needsReviewDespiteAllow(action, [target]);

  it("flags secret files and links that carry data", () => {
    for (const target of ["cat .env", "cat ~/.ssh/config", "grep x /srv/app/.env.local", "cat server.pem", "cat /proc/1/environ"]) {
      assert.equal(review("shell", target), true, target);
    }
    assert.equal(review("read", "/home/u/.config/gh/hosts.yml"), true);
    assert.equal(review("webfetch", "https://x.example/?d=c2VjcmV0LXZhbHVlLWhlcmUtMTIzNDU2"), true);
  });

  it("leaves ordinary reads and links alone", () => {
    for (const target of ["cat .env.example", "grep -r process.env src", "cat src/key.ts", "cat docs/environment.md"]) {
      assert.equal(review("shell", target), false, target);
    }
    assert.equal(review("webfetch", "https://docs.example/en/docs/some-long-page-name-about-permissions?lang=pt"), false);
  });
});

describe("auto mode judge input", () => {
  it("keeps the end of a long user message and never uses the assistant's words as the user's", () => {
    const state = buildClefState({
      action: "shell",
      resources: ["git push"],
      workspaceDir: "/w",
      outsideWorkspace: false,
      outsidePaths: [],
      userIntent: "old intent",
      userMessages: [`${"x".repeat(5_000)} não faça push ainda`],
    });
    assert.match(state, /não faça push ainda/);
    assert.doesNotMatch(state, /old intent/);
  });

  it("keeps partial extra answers of a chat judge and only drops empty ones", () => {
    const base = { reason: "r", decision: "ask", confidence: 0.8, risk_level: 2, secret_risk: 0.1 };
    const signals = { user_requested: 1, user_forbids: 0, reveals_secrets: 0, irreversible: 0, outside_project: 0.9, opens_access: 0 };
    assert.deepEqual(parseChatVerdict(JSON.stringify({ ...base, ...signals }), "m")?.signals, signals);
    assert.deepEqual(parseChatVerdict(JSON.stringify({ ...base, user_requested: 1 }), "m")?.signals, { user_requested: 1 });
    assert.equal(parseChatVerdict(JSON.stringify(base), "m")?.signals, undefined);
  });
});
