import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { persistGuardMode, resolveConfig } from "../config.js";

describe("persistGuardMode + resolveConfig round-trip", () => {
  it("writes mode to a temp .env keeping keys, survives fresh resolveConfig and clears cleanly", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "guard-mode-"));
    try {
      const envFile = path.join(dir, ".env");
      writeFileSync(envFile, "OLLAMA_API_KEY=secret-test-key\n\n# comentário\n", { mode: 0o600 });

      const saved = persistGuardMode("auto", envFile);
      assert.equal(saved.saved, true);
      assert.equal(saved.path, envFile);
      assert.match(readFileSync(envFile, "utf8"), /OLLAMA_API_KEY=secret-test-key/);
      assert.equal(resolveConfig({ envFile }, {}, { disableDotEnv: false }).mode, "auto");
      // Fresh resolveConfig with default options.mode still prefers the saved .env mode
      assert.equal(resolveConfig({ envFile, mode: "strict" }, {}, { disableDotEnv: false }).mode, "auto");
      // Real environment variable beats .env
      assert.equal(resolveConfig({ envFile }, { OPENCODE_GUARD_MODE: "permissive" }, { disableDotEnv: false }).mode, "permissive");
      // Tests with disableDotEnv ignore .env completely
      assert.equal(resolveConfig({ envFile, mode: "strict" }, {}, { disableDotEnv: true }).mode, "strict");

      persistGuardMode("balanced", envFile);
      assert.equal(resolveConfig({ envFile }, {}, { disableDotEnv: false }).mode, "balanced");
      persistGuardMode(null, envFile);
      assert.equal(resolveConfig({ envFile }, {}, { disableDotEnv: false }).mode, "balanced");
      assert.doesNotMatch(readFileSync(envFile, "utf8"), /OPENCODE_GUARD_MODE/);
      assert.match(readFileSync(envFile, "utf8"), /OLLAMA_API_KEY=secret-test-key/);
      if (process.platform !== "win32") assert.equal(statSync(envFile).mode & 0o777, 0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
