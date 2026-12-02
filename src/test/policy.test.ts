import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { redactSecrets } from "../audit.js";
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
