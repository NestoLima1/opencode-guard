import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it, type TestContext } from "node:test";
import { parseDotEnv, resolveConfig } from "../config.js";

function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "clef setup ")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const opencode = path.join(dir, "config", "opencode");
  mkdirSync(opencode, { recursive: true });
  const config = path.join(opencode, "opencode.jsonc");
  const envFile = path.join(dir, ".env");
  copyFileSync("setup.sh", path.join(dir, "setup.sh"));
  copyFileSync("package.json", path.join(dir, "package.json"));
  // Exercise setup.sh without installing dependencies or reloading a real OpenCode instance.
  writeFileSync(path.join(dir, "npm"), "#!/bin/sh\nmkdir -p dist && touch dist/index.js\n", { mode: 0o755 });
  writeFileSync(path.join(dir, "opencode"), "#!/bin/sh\necho 2.4.3\n", { mode: 0o755 });
  const env = { PATH: dir + path.delimiter + process.env.PATH, HOME: dir, XDG_CONFIG_HOME: path.dirname(opencode) };
  function run(args: string[], keys = {}, status = 0) {
    const options = { cwd: dir, env: { ...env, ...keys }, detached: true, timeout: 5000, encoding: "utf8" } as const;
    const result = spawnSync("bash", ["setup.sh", ...args], options);
    assert.equal(result.status, status, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /fake-key/);
    return result.stdout + result.stderr;
  }
  function menu(input: string, args = "modelo", extraEnv = {}) {
    const result = spawnSync("script", ["-qec", `bash setup.sh ${args}`, "/dev/null"], {
      cwd: dir,
      env: { ...env, OPENROUTER_API_KEY: "fake-key-or", OLLAMA_API_KEY: "fake-key-ol", ...extraEnv },
      input,
      encoding: "utf8",
      timeout: 5000,
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout, /fake-key/);
    return result.stdout;
  }
  const read = () => readFileSync(config, "utf8");
  const backups = () => readdirSync(opencode).filter((f) => f.includes(".copia-"));
  return { dir, opencode, config, envFile, run, menu, read, backups };
}

const terminal = { skip: process.platform !== "linux" || spawnSync("script", ["--version"]).status !== 0 };

describe("setup.sh model selection", { skip: process.platform === "win32" }, () => {
  it("retries invalid input and accepts a menu number in a terminal", terminal, (t) => {
    const { menu, read } = fixture(t);
    assert.match(menu("9\n3\n", "instalar"), /Escolha de 1 a 5/);
    assert.equal(JSON.parse(read()).plugins[0].options.model, "cloudflare/clef-flash");
  });

  it("offers installation from the model menu only after confirmation", terminal, (t) => {
    const { menu, read, dir, opencode } = fixture(t);
    assert.match(menu("liquid/d1.3\nn\n"), /Instalar o plugin/);
    assert.deepEqual(readdirSync(opencode), []);
    assert.ok(!readdirSync(dir).includes(".env"));
    menu("liquid/d1.3\ns\n");
    assert.deepEqual(JSON.parse(read()).plugins[0].options, { provider: "openrouter", model: "liquid/d1.3" });
    menu("5\norg/decisor:1.0\n");
    assert.deepEqual(JSON.parse(read()).plugins[0].options, { provider: "ollama", model: "org/decisor:1.0" });
  });

  it("lists only text decision models and supports manual IDs offline", terminal, (t) => {
    const { dir, config, menu, read } = fixture(t);
    writeFileSync(config, JSON.stringify({ plugins: [dir] }));
    writeFileSync(path.join(dir, "mock.cjs"), `
      globalThis.fetch = async (url, options) => {
        if (url !== "https://openrouter.ai/api/v1/models?output_modalities=decisions" ||
            options.headers || process.env.OFFLINE) throw Error();
        const architecture = { input_modalities: ["text"], output_modalities: ["decisions"] };
        return Response.json({ data: [
          { id: "org/decisor:free", architecture },
          { id: "org/decisor:free", architecture },
          { id: "org/chat", architecture: { ...architecture, output_modalities: ["text"] } },
          { id: "org/image", architecture: { ...architecture, input_modalities: ["image"] } },
          { id: "org/invalid id", architecture }
        ] });
      };
    `);
    const mock = { NODE_OPTIONS: "--require=./mock.cjs" };
    const output = menu("4\n99\n1\n", "modelo", mock);
    assert.match(output, /1\) org\/decisor:free/);
    assert.match(output, /Número ou ID inválido/);
    assert.doesNotMatch(output, /org\/(chat|invalid|image)|2\) org\/decisor/);
    assert.equal(JSON.parse(read()).plugins[0].options.model, "org/decisor:free");
    const offline = menu("4\n~org/latest\n", "modelo", { ...mock, OFFLINE: "1" });
    assert.match(offline, /Catálogo indisponível/);
    assert.equal(JSON.parse(read()).plugins[0].options.model, "~org/latest");
  });

  it("finds the registered file URL in JSON even when JSONC exists", (t) => {
    const { config, opencode, run, read, dir } = fixture(t);
    const json = path.join(opencode, "opencode.json");
    const url = pathToFileURL(path.join(dir, "dist", "index.js")).href;
    writeFileSync(config, "{}");
    writeFileSync(json, JSON.stringify({ plugins: [url] }));
    run(["modelo", "openrouter", "liquid/d1.3"], { OPENROUTER_API_KEY: "fake-key-or" });
    assert.equal(read(), "{}");
    assert.deepEqual(JSON.parse(readFileSync(json, "utf8")).plugins, [
      { package: url, options: { provider: "openrouter", model: "liquid/d1.3" } },
    ]);
  });

  it("accepts custom provider IDs, keeps them on update and rejects invalid IDs", (t) => {
    const { run, read } = fixture(t);
    run(["instalar", "org/decisor:free"], { OPENROUTER_API_KEY: "fake-key-or" });
    assert.deepEqual(JSON.parse(read()).plugins[0].options, { provider: "openrouter", model: "org/decisor:free" });
    run(["modelo", "ollama", "org/model:v1"], { OLLAMA_API_KEY: "fake-key-ol" });
    run(["atualizar"]);
    const saved = read();
    assert.deepEqual(JSON.parse(saved).plugins[0].options, { provider: "ollama", model: "org/model:v1" });
    for (const args of [["modelo", "org/no spaces"], ["modelo", "org/a\nb"], ["modelo", "invalid", "test"]]) {
      assert.match(run(args, {}, 1), /inválido/);
    }
    assert.equal(read(), saved);
  });

  it("never registers a new copy from a non-interactive switch or over another installation", (t) => {
    const { run, opencode, config, read } = fixture(t);
    assert.match(run(["modelo", "liquid/d1.3"], {}, 1), /setup.sh instalar openrouter liquid\/d1.3/);
    assert.deepEqual(readdirSync(opencode), []);
    const original = JSON.stringify({ plugins: ["opencode-clef-guard"] });
    writeFileSync(config, original);
    assert.match(run(["modelo", "liquid/d1.3"], {}, 1), /outra cópia/);
    assert.equal(read(), original);
  });

  it("installs with the selected provider's key, keeps it on update and switches without losing keys", (t) => {
    const { run, read, envFile, backups } = fixture(t);
    run(["instalar", "cloudflare/clef-flash"], { OPENROUTER_API_KEY: "fake-key-or" });
    const selected = () => resolveConfig(JSON.parse(read()).plugins[0].options, {});
    assert.equal(selected().model, "cloudflare/clef-flash");
    assert.equal(selected().apiKeyEnv, "OPENROUTER_API_KEY");
    run([]);
    run(["modelo", "cloudflare/clef-flash"]);
    assert.deepEqual(backups(), []);
    run(["modelo", "clef:27b"], { OLLAMA_API_KEY: "fake-key-ollama" });
    assert.equal(selected().model, "clef:27b");
    assert.equal(selected().provider, "ollama");
    assert.deepEqual(parseDotEnv(readFileSync(envFile, "utf8")), {
      OPENROUTER_API_KEY: "fake-key-or",
      OLLAMA_API_KEY: "fake-key-ollama",
    });
    assert.equal(backups().length, 1);
  });

  it("updates only this plugin's options and backs up the original JSONC", (t) => {
    const { dir, config, opencode, run, read, backups } = fixture(t);
    const original = `{
      "model": "unchanged",
      "plugins": [
        { "package": "other", "options": { "model": "other" } },
        { "package": "${dir}", "options": {
          "mode": "strict", // keep this
          "nested": { "provider": "unchanged" },
          "model": /* keep this too */ "clef:27b",
        } },
      ],
    }`;
    writeFileSync(config, original);
    run(["modelo", "cloudflare/clef"], { OPENROUTER_API_KEY: "fake-key-or" });
    assert.equal(readFileSync(path.join(opencode, backups()[0]!), "utf8"), original);
    assert.equal(read(), original.replace('"clef:27b",', '"cloudflare/clef",\n          "provider": "openrouter"'));
  });

  it("supports older registrations and defaults to Ollama on new installs", (t) => {
    const { dir, config, run, read } = fixture(t);
    run([], { OLLAMA_API_KEY: "fake-key-ollama" });
    assert.equal(JSON.parse(read()).plugins[0].options.model, "clef:27b");
    for (const item of [dir, { package: dir }]) {
      writeFileSync(config, JSON.stringify({ plugins: [item] }));
      run(["model", "cloudflare/clef"], { OPENROUTER_API_KEY: "fake-key-or" });
      assert.deepEqual(JSON.parse(read()).plugins, [
        { package: dir, options: { provider: "openrouter", model: "cloudflare/clef" } },
      ]);
    }
  });

  it("keeps the config intact on invalid input or missing keys", (t) => {
    const { dir, config, run, read, backups } = fixture(t);
    const original = JSON.stringify({ plugins: [{ package: dir }] });
    writeFileSync(config, original);
    assert.match(run(["modelo"], {}, 1), /Sem terminal/);
    assert.match(run(["modelo", "invalid"], {}, 1), /inválido/);
    assert.match(run(["modelo", "cloudflare/clef"], {}, 1), /OPENROUTER_API_KEY/);
    assert.equal(read(), original);
    assert.deepEqual(backups(), []);
  });

  it("avoids sending a key to another provider through a fixed endpoint or shared key", (t) => {
    const { dir, config, envFile, run, read, backups } = fixture(t);
    const custom = JSON.stringify({ plugins: [{ package: dir, options: { endpoint: "http://localhost" } }] });
    writeFileSync(config, custom);
    assert.match(run(["modelo", "cloudflare/clef"], {}, 1), /endpoint/);
    assert.equal(read(), custom);
    const original = JSON.stringify({ plugins: [{ package: dir }] });
    writeFileSync(config, original);
    writeFileSync(envFile, "OPENCODE_CLEF_API_KEY=fake-key-shared\n");
    assert.match(run(["modelo", "cloudflare/clef"], {}, 1), /OPENCODE_CLEF_API_KEY/);
    assert.equal(read(), original);
    assert.deepEqual(backups(), []);
  });
});
