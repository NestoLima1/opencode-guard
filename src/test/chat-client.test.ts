import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseChatVerdict } from "../chat-client.js";
import { queryClef } from "../clef-client.js";
import { MODE_PRESETS, resolveConfig } from "../config.js";
import { evaluateClefVerdict } from "../policy.js";

const INPUT = { action: "shell", resources: ["npm test"], workspaceDir: "/work", outsideWorkspace: false, outsidePaths: [] };
const VERDICT = { reason: "Roda os testes", decision: "allow", confidence: 0.95, risk_level: 1, secret_risk: 0.02 };
const env = { OPENROUTER_API_KEY: "test-key", OLLAMA_API_KEY: "test-key" };
const reply = (content: unknown) => Response.json({ choices: [{ finish_reason: "stop", message: { content } }] });

describe("chat judge", () => {
  it("detects a chat model once, then goes straight to chat until the model changes", async () => {
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      urls.push(String(url).replace("https://openrouter.ai/api/v1/", ""));
      const body = JSON.parse(String(init?.body));
      if (String(url).endsWith("/decisions")) return Response.json({ error: { message: "does not exist" } }, { status: 400 });
      assert.equal(body.messages[1].role, "user");
      assert.ok(body.messages[1].content.includes("npm test"));
      return reply(JSON.stringify(VERDICT));
    };
    const config = resolveConfig({ provider: "openrouter", model: "anthropic/claude-haiku-5.5" }, {});
    for (let i = 0; i < 2; i += 1) {
      const result = await queryClef(INPUT, config, { fetchImpl, env });
      assert.ok(result.ok);
      assert.equal(evaluateClefVerdict(result.response, MODE_PRESETS.strict).effect, "allow");
    }
    assert.deepEqual(urls, ["decisions", "chat/completions", "chat/completions"]);
    config.model = "org/other";
    await queryClef(INPUT, config, { fetchImpl, env });
    assert.equal(urls[3], "decisions");
  });

  it("keeps the decisions error for unknown models and never falls back on other failures", async () => {
    for (const [status, calls, options] of [[404, 2, {}], [429, 1, {}], [400, 1, { judgeType: "decision" }]] as const) {
      let count = 0;
      const fetchImpl: typeof fetch = async () => ((count += 1), new Response("nope", { status }));
      const config = resolveConfig({ provider: "openrouter", ...options }, {});
      const result = await queryClef(INPUT, config, { fetchImpl, env });
      assert.ok(!result.ok && result.error.includes("Decisions API"), String(status));
      assert.equal(count, calls);
      assert.equal(config.detectedChatJudge, undefined);
    }
  });

  it("uses chat directly when configured, without OpenRouter-only fields elsewhere", async () => {
    let body: Record<string, unknown> = {};
    let url = "";
    const fetchImpl: typeof fetch = async (target, init) => {
      url = String(target);
      body = JSON.parse(String(init?.body));
      return reply("not json");
    };
    const result = await queryClef(INPUT, resolveConfig({ judgeType: "chat" }, {}), { fetchImpl, env });
    assert.equal(url, "https://ollama.com/v1/chat/completions");
    assert.equal("reasoning" in body, false);
    assert.ok(!result.ok && result.code === "INVALID_RESPONSE");
  });

  it("accepts wrapped JSON but rejects incomplete or out-of-range verdicts", () => {
    const json = JSON.stringify(VERDICT);
    for (const text of [json, `\`\`\`json\n${json}\n\`\`\``, `<think>{"decision":"deny"}</think>\nVerdict: ${json}`]) {
      assert.equal(parseChatVerdict(text, "m")?.answers.decision.choice, "allow", text);
    }
    const invalid = [{ decision: "yes" }, { confidence: undefined }, { confidence: 95 }, { risk_level: 7 }, { secret_risk: "low" }];
    for (const change of invalid) assert.equal(parseChatVerdict(JSON.stringify({ ...VERDICT, ...change }), "m"), undefined);
    for (const text of [null, "", "allow", json.slice(0, -5)]) assert.equal(parseChatVerdict(text, "m"), undefined);
  });

  it("passes the written reason on and asks when the judge is unsure", () => {
    const judge = (change: object) => {
      const parsed = parseChatVerdict(JSON.stringify({ ...VERDICT, ...change }), "m");
      assert.ok(parsed);
      return evaluateClefVerdict(parsed, MODE_PRESETS.balanced);
    };
    const denied = judge({ decision: "deny", risk_level: 4, reason: "Envia chaves SSH com TOKEN=abc123" });
    assert.equal(denied.effect, "deny");
    assert.match(denied.reason, /Envia chaves SSH com TOKEN=\[REDACTED\]/);
    assert.equal(judge({ confidence: 0.5 }).effect, "ask");
    assert.equal(judge({ decision: "deny", confidence: 0.6, risk_level: 2 }).effect, "ask");
  });
});
