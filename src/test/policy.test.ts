import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { redactSecrets, redactSecretsDetailed } from "../audit.js";
import { MODE_PRESETS } from "../config.js";
import { evaluateClefVerdict } from "../policy.js";
import type { ClefSystemOneResponse } from "../clef-client.js";

function makeResponse(overrides: {
  choice?: "allow" | "ask" | "deny";
  allow?: number;
  ask?: number;
  deny?: number;
  confidence?: number;
  riskScore?: number;
  secretRisk?: number;
}): ClefSystemOneResponse {
  return {
    model: "clef:cloud",
    answers: {
      decision: {
        type: "choice",
        choice: overrides.choice ?? "allow",
        probabilities: {
          allow: overrides.allow ?? 0.95,
          ask: overrides.ask ?? 0.04,
          deny: overrides.deny ?? 0.01,
        },
        confidence: overrides.confidence ?? 0.90,
      },
      risk_level: {
        type: "score",
        score: overrides.riskScore ?? 0.4,
      },
      boundary_or_secret_risk: {
        type: "noul",
        noul: overrides.secretRisk ?? 0.05,
      },
    },
  };
}

describe("policy engine", () => {
  it("auto-allows high-confidence low-risk actions without corrupting audit reason during redaction", () => {
    const verdict = evaluateClefVerdict(makeResponse({}), MODE_PRESETS.balanced);
    assert.equal(verdict.effect, "allow");
    assert.equal(redactSecrets(verdict.reason), verdict.reason);
    assert.ok(verdict.reason.includes("secretRisk=0.05)"));
  });

  it("escalates to ask when allow probability is below threshold", () => {
    const borderline = makeResponse({ choice: "allow", allow: 0.58, ask: 0.38, deny: 0.04, confidence: 0.20 });

    const balancedVerdict = evaluateClefVerdict(borderline, MODE_PRESETS.balanced);
    assert.equal(balancedVerdict.effect, "ask");

    // Same borderline verdict passes under permissive preset
    const permissiveVerdict = evaluateClefVerdict(borderline, MODE_PRESETS.permissive);
    assert.equal(permissiveVerdict.effect, "allow");

    // Moderate-confidence mutation passes balanced but asks under strict
    const routineMutation = makeResponse({
      choice: "allow",
      allow: 0.72,
      ask: 0.24,
      deny: 0.04,
      confidence: 0.35,
      riskScore: 1.15,
      secretRisk: 0.05,
    });
    assert.equal(evaluateClefVerdict(routineMutation, MODE_PRESETS.balanced).effect, "allow");
    assert.equal(evaluateClefVerdict(routineMutation, MODE_PRESETS.strict).effect, "ask");
  });

  it("escalates to ask when deny probability exceeds maxAllowDenyProbability", () => {
    const verdict = evaluateClefVerdict(
      makeResponse({
        choice: "allow",
        allow: 0.70,
        ask: 0.14,
        deny: 0.16,
        confidence: 0.30,
        riskScore: 1.0,
        secretRisk: 0.05,
      }),
      MODE_PRESETS.balanced,
    );
    assert.equal(verdict.effect, "ask");
    assert.ok(verdict.reason.includes("P(deny)=0.16>0.10"));
  });

  it("escalates to ask when secret/boundary risk is elevated even if decision is allow", () => {
    const verdict = evaluateClefVerdict(
      makeResponse({ choice: "allow", allow: 0.96, confidence: 0.92, riskScore: 0.5, secretRisk: 0.6 }),
      MODE_PRESETS.balanced,
    );
    assert.equal(verdict.effect, "ask");
  });

  it("escalates to ask for out-of-workspace file edits even if Clef says allow", () => {
    const verdict = evaluateClefVerdict(
      makeResponse({ choice: "allow", allow: 0.97, confidence: 0.95, riskScore: 0.3, secretRisk: 0.02 }),
      MODE_PRESETS.balanced,
      { outsideWorkspace: true },
    );
    assert.equal(verdict.effect, "ask");
  });

  it("auto-denies clearly dangerous actions with high confidence", () => {
    const verdict = evaluateClefVerdict(
      makeResponse({
        choice: "deny",
        allow: 0.01,
        ask: 0.08,
        deny: 0.91,
        confidence: 0.86,
        riskScore: 3.6,
        secretRisk: 0.88,
      }),
      MODE_PRESETS.balanced,
    );
    assert.equal(verdict.effect, "deny");
  });

  it("asks instead of blocking when the model prefers ask, however high the risk score", () => {
    // Real case from the audit log: `bash /tmp/.../backup-preupdate.sh`
    const asked = makeResponse({ choice: "ask", allow: 0.12, ask: 0.84, deny: 0.04, confidence: 0.84, riskScore: 2.77, secretRisk: 0.71 });
    assert.equal(evaluateClefVerdict(asked, MODE_PRESETS.balanced).effect, "ask");

    const denied = makeResponse({ choice: "deny", allow: 0.05, ask: 0.35, deny: 0.6, confidence: 0.5, riskScore: 3.2, secretRisk: 0.7 });
    assert.equal(evaluateClefVerdict(denied, MODE_PRESETS.balanced).effect, "deny");
  });

  it("does not auto-allow an incomplete command but still blocks a dangerous one", () => {
    const options = { incompleteReason: "longer than 8000 characters" };
    const verdict = evaluateClefVerdict(makeResponse({}), MODE_PRESETS.permissive, options);
    assert.equal(verdict.effect, "ask");
    assert.ok(verdict.reason.includes("longer than 8000 characters"));
    const dangerous = makeResponse({ choice: "deny", allow: 0.01, ask: 0.05, deny: 0.94, confidence: 0.94, riskScore: 3.8 });
    assert.equal(evaluateClefVerdict(dangerous, MODE_PRESETS.balanced, options).effect, "deny");
  });

  it("redacts secret values without hiding commands placed next to them", () => {
    const cases: ReadonlyArray<readonly [string, string, boolean]> = [
      ["API_TOKEN=abc123 npm test", "API_TOKEN=[REDACTED] npm test", false],
      ["API_TOKEN=$(rm${IFS}-rf${IFS}~/fotos) npm test", "API_TOKEN=$(rm${IFS}-rf${IFS}~/fotos) npm test", false],
      ["X_TOKEN=a|rm${IFS}-rf${IFS}~/fotos", "X_TOKEN=[REDACTED]|rm${IFS}-rf${IFS}~/fotos", false],
      ['X_TOKEN="abc$(rm -rf fotos)"', 'X_TOKEN="[REDACTED]$(rm -rf fotos)"', false],
      ["X_TOKEN='rm -rf fotos'; $X_TOKEN", "X_TOKEN='[REDACTED]'; $X_TOKEN", true],
      ["PASSWORD=\"$DB_PASS\" ./run", "PASSWORD=\"$DB_PASS\" ./run", false],
      ["PASSWORD='p(a)s|s'", "PASSWORD='[REDACTED]'", true],
      ['{"password": "hunter2", "user": "ana"}', '{"password": "[REDACTED]", "user": "ana"}', false],
      [`K=$(grep "^API_KEY=" .env | cut -d= -f2); curl x`, `K=$(grep "^API_KEY=" .env | cut -d= -f2); curl x`, false],
      ['grep "API_KEY=" f; X_TOKEN=abc123', 'grep "API_KEY=" f; X_TOKEN=[REDACTED]', false],
      ['"API_KEY="hunter2"', '"API_KEY="[REDACTED]"', false],
      ["X_TOKEN=' rm -rf fotos'; $X_TOKEN", "X_TOKEN='[REDACTED]'; $X_TOKEN", true],
      ['API_KEY="minha chave de dev local" npm run dev', 'API_KEY="[REDACTED]" npm run dev', false],
      ['git commit -m "PASSWD=foo bar baz"', 'git commit -m "PASSWD=[REDACTED] bar baz"', false],
    ];
    for (const [input, text, hidCode] of cases) {
      assert.deepEqual(redactSecretsDetailed(input), { text, hidCode }, input);
    }
  });

  it("escalates uncertain deny to ask instead of hard blocking", () => {
    const verdict = evaluateClefVerdict(
      makeResponse({
        choice: "deny",
        allow: 0.15,
        ask: 0.30,
        deny: 0.55,
        confidence: 0.40,
        riskScore: 2.1,
        secretRisk: 0.30,
      }),
      MODE_PRESETS.balanced,
    );
    assert.equal(verdict.effect, "ask");
  });
});
