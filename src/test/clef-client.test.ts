import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseDotEnv, resolveApiKey, resolveConfig } from "../config.js";
import { buildClefState, queryClef } from "../clef-client.js";

describe("clef-client", () => {
  it("redacts secrets and caps payload size well below 64 KiB", () => {
    const hugeMetadata = {
      token: "Bearer super_secret_token_12345",
      password: "plain secret",
      nested: { command: 'DB_PASSWORD="quoted-secret" ./run' },
      diff: "x".repeat(50_000),
    };
    const state = buildClefState({
      action: "shell",
      resources: ["OLLAMA_API_KEY=my-secret-value npm test"],
      workspaceDir: "/home/ernesto/project",
      outsideWorkspace: false,
      outsidePaths: [],
      metadata: hugeMetadata,
      userIntent: "Run tests with sk-1234567890abcdef123456",
      assistantExplanation: "Check status using Bearer another_secret_token_999",
      rawCommand: "for f in a b; do echo $f; done",
    });

    assert.equal(state.includes("my-secret-value"), false);
    assert.equal(state.includes("super_secret_token_12345"), false);
    assert.equal(state.includes("plain secret"), false);
    assert.equal(state.includes("quoted-secret"), false);
    assert.equal(state.includes("sk-1234567890abcdef123456"), false);
    assert.equal(state.includes("another_secret_token_999"), false);
    assert.ok(state.includes("Assistant's stated purpose"));
    assert.ok(state.includes("Full unsplit shell command:"));
    assert.ok(Buffer.byteLength(state, "utf8") < 16_000);
  });

  it("returns MISSING_API_KEY when env var is absent", async () => {
    const config = resolveConfig({}, {});
    const res = await queryClef(
      {
        action: "shell",
        resources: ["npm test"],
        workspaceDir: "/home/ernesto/project",
        outsideWorkspace: false,
        outsidePaths: [],
      },
      config,
      { env: {} },
    );

    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.code, "MISSING_API_KEY");
    }
  });

  it("sends proper System One request and parses valid response", async () => {
    let capturedUrl = "";
    let capturedAuth = "";
    let capturedBody: Record<string, unknown> = {};

    const mockFetch: typeof fetch = async (url, init) => {
      capturedUrl = String(url);
      const headers = init?.headers as Record<string, string>;
      capturedAuth = headers.Authorization ?? "";
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;

      return new Response(
        JSON.stringify({
          model: "clef:cloud",
          answers: {
            decision: {
              type: "choice",
              choice: "allow",
              probabilities: { allow: 0.94, ask: 0.05, deny: 0.01 },
              confidence: 0.89,
            },
            risk_level: { type: "score", score: 0.35, confidence: 0.82 },
            boundary_or_secret_risk: { type: "noul", noul: 0.03 },
          },
          usage: { input_tokens: 210, output_tokens: 0 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const config = resolveConfig({ model: "clef:cloud" }, { OLLAMA_API_KEY: "test-key" });
    const res = await queryClef(
      {
        action: "shell",
        resources: ["npm test"],
        workspaceDir: "/home/ernesto/project",
        outsideWorkspace: false,
        outsidePaths: [],
      },
      config,
      { fetchImpl: mockFetch, env: { OLLAMA_API_KEY: "test-key" } },
    );

    assert.equal(capturedUrl, "https://ollama.com/v1/systemone");
    assert.equal(capturedAuth, "Bearer test-key");
    assert.equal(capturedBody.model, "clef:cloud");
    assert.ok(capturedBody.questions && typeof capturedBody.questions === "object");

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.response.answers.decision.choice, "allow");
      assert.equal(res.response.answers.risk_level.score, 0.35);
      assert.equal(res.response.answers.boundary_or_secret_risk.noul, 0.03);
    }
  });

  it("handles HTTP errors gracefully without throwing", async () => {
    const mockFetch: typeof fetch = async () => new Response("rate limit exceeded", { status: 429 });
    const config = resolveConfig({}, { OLLAMA_API_KEY: "test-key" });
    const res = await queryClef(
      {
        action: "shell",
        resources: ["npm test"],
        workspaceDir: "/home/ernesto/project",
        outsideWorkspace: false,
        outsidePaths: [],
      },
      config,
      { fetchImpl: mockFetch, env: { OLLAMA_API_KEY: "test-key" } },
    );

    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.code, "HTTP_ERROR");
      assert.equal(res.status, 429);
    }
  });

  it("parses .env files and gives envFile priority over stale shell OLLAMA_API_KEY", () => {
    const parsed = parseDotEnv(`
      # comment
      export OLLAMA_API_KEY="fresh-key-123"
      OTHER='val'
    `);
    assert.equal(parsed.OLLAMA_API_KEY, "fresh-key-123");
    assert.equal(parsed.OTHER, "val");

    const dir = mkdtempSync(path.join(os.tmpdir(), "clef-env-test-"));
    try {
      const envPath = path.join(dir, ".env");
      writeFileSync(envPath, "OLLAMA_API_KEY=from-dotenv-file\n", "utf8");
      const config = resolveConfig({ envFile: envPath }, {});
      const key = resolveApiKey(config, { OLLAMA_API_KEY: "stale-shell-key" });
      assert.equal(key, "from-dotenv-file");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads OPENCODE_GUARD_* and still accepts the previous OPENCODE_CLEF_* names", () => {
    assert.equal(resolveConfig({}, { OPENCODE_CLEF_MODE: "strict" }).mode, "strict");
    assert.equal(resolveConfig({}, { OPENCODE_CLEF_MODE: "strict", OPENCODE_GUARD_MODE: "auto" }).mode, "auto");
    const config = resolveConfig({}, {});
    const key = (env: NodeJS.ProcessEnv) => resolveApiKey(config, env, { disableDotEnv: true });
    assert.equal(key({ OPENCODE_CLEF_API_KEY: "old" }), "old");
    assert.equal(key({ OPENCODE_CLEF_API_KEY: "old", OPENCODE_GUARD_API_KEY: "new" }), "new");
  });
});
