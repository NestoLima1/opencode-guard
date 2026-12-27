import type { ClefSystemOneResponse } from "./clef-client.js";
import type { Thresholds } from "./config.js";

export interface PolicyMetrics {
  readonly choice: "allow" | "ask" | "deny";
  readonly allowProb: number;
  readonly askProb: number;
  readonly denyProb: number;
  readonly confidence: number;
  readonly riskScore: number;
  readonly secretRisk: number;
}

export interface PolicyVerdict {
  readonly effect: "allow" | "ask" | "deny";
  readonly reason: string;
  readonly metrics: PolicyMetrics;
}

function fmt(n: number): string {
  return n.toFixed(2);
}

export function evaluateClefVerdict(
  response: ClefSystemOneResponse,
  thresholds: Thresholds,
  options: {
    readonly outsideWorkspace?: boolean;
    /** Set when part of the command was cut or hidden, i.e. the model judged something it could not fully see. */
    readonly incompleteReason?: string;
  } = {},
): PolicyVerdict {
  const { decision, risk_level, boundary_or_secret_risk } = response.answers;

  const metrics: PolicyMetrics = {
    choice: decision.choice,
    allowProb: decision.probabilities.allow,
    askProb: decision.probabilities.ask,
    denyProb: decision.probabilities.deny,
    confidence: decision.confidence,
    riskScore: risk_level.score,
    secretRisk: boundary_or_secret_risk.noul,
  };

  const because = response.rationale ? `. Judge's reason: ${response.rationale}` : "";

  // 1. High-confidence dangerous action -> auto-deny
  const highConfidenceDeny =
    decision.choice === "deny" &&
    decision.probabilities.deny >= thresholds.minDenyProbability &&
    decision.confidence >= thresholds.minDenyConfidence;

  // A critical score only reinforces a "deny" choice. When the model prefers "ask", the human decides.
  const criticalRiskDeny =
    risk_level.score >= thresholds.minDenyRiskScore && decision.choice === "deny";

  if (highConfidenceDeny || criticalRiskDeny) {
    return {
      effect: "deny",
      reason: `OpenCode Guard blocked high-risk action (choice=${decision.choice}, P(deny)=${fmt(metrics.denyProb)}, risk=${fmt(metrics.riskScore)}/4, secret/boundary=${fmt(metrics.secretRisk)})${because}`,
      metrics,
    };
  }

  // 2. Never auto-allow actions explicitly targeting paths outside the workspace
  if (options.outsideWorkspace) {
    return {
      effect: "ask",
      reason: `OpenCode Guard escalated out-of-workspace action for manual review (risk=${fmt(metrics.riskScore)}/4)${because}`,
      metrics,
    };
  }

  // 3. Never auto-allow a command the model could not see in full
  if (options.incompleteReason) {
    return {
      effect: "ask",
      reason: `OpenCode Guard requires human confirmation (command not fully visible to the model: ${options.incompleteReason})${because}`,
      metrics,
    };
  }

  // 4. Safe with calibrated confidence across all 3 orthogonal signals -> auto-allow
  const safeAllow =
    decision.choice === "allow" &&
    decision.probabilities.allow >= thresholds.minAllowProbability &&
    decision.confidence >= thresholds.minAllowConfidence &&
    decision.probabilities.deny <= thresholds.maxAllowDenyProbability &&
    risk_level.score <= thresholds.maxAllowRiskScore &&
    boundary_or_secret_risk.noul <= thresholds.maxSecretRisk;

  if (safeAllow) {
    return {
      effect: "allow",
      reason: `OpenCode Guard auto-approved (P(allow)=${fmt(metrics.allowProb)}, conf=${fmt(metrics.confidence)}, risk=${fmt(metrics.riskScore)}/4, secretRisk=${fmt(metrics.secretRisk)})${because}`,
      metrics,
    };
  }

  // 5. Everything uncertain, medium-risk, or with conflicting signals -> fail-safe ask
  const triggers: string[] = [];
  if (decision.choice !== "allow") triggers.push(`choice=${decision.choice}`);
  if (decision.probabilities.allow < thresholds.minAllowProbability) {
    triggers.push(`P(allow)=${fmt(metrics.allowProb)}<${fmt(thresholds.minAllowProbability)}`);
  }
  if (decision.confidence < thresholds.minAllowConfidence) {
    triggers.push(`conf=${fmt(metrics.confidence)}<${fmt(thresholds.minAllowConfidence)}`);
  }
  if (decision.probabilities.deny > thresholds.maxAllowDenyProbability) {
    triggers.push(`P(deny)=${fmt(metrics.denyProb)}>${fmt(thresholds.maxAllowDenyProbability)}`);
  }
  if (risk_level.score > thresholds.maxAllowRiskScore) {
    triggers.push(`risk=${fmt(metrics.riskScore)}>${fmt(thresholds.maxAllowRiskScore)}`);
  }
  if (boundary_or_secret_risk.noul > thresholds.maxSecretRisk) {
    triggers.push(`secretRisk=${fmt(metrics.secretRisk)}>${fmt(thresholds.maxSecretRisk)}`);
  }

  return {
    effect: "ask",
    reason: `OpenCode Guard requires human confirmation (${triggers.join(", ")})${because}`,
    metrics,
  };
}
