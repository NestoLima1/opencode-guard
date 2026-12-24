import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { collectScripts, findOutsidePaths, resolveCommandDir } from "../shell-context.js";

describe("shell context", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "clef-context-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name: string, content: string | Buffer) => {
    writeFileSync(path.join(dir, name), content);
    return path.join(dir, name);
  };

  it("finds the script each interpreter runs", () => {
    write("a.sh", "echo from-script\n");
    const commands = [
      `bash ${dir}/a.sh`,
      `bash -eu "${dir}/a.sh" --flag`,
      "bash -e ./a.sh",
      `NODE_ENV=x timeout 30s python3 -u ${dir}/a.sh`,
      `/usr/bin/env bash ${dir}/a.sh`,
      `source ${dir}/a.sh`,
      `. ${dir}/a.sh`,
    ];
    for (const command of commands) {
      assert.equal(collectScripts([command], dir)[0]?.content, "echo from-script\n", command);
    }
  });

  it("ignores inline programs, modules and ordinary commands", () => {
    const commands = [
      "bash -c 'echo hi'",
      "bash -lc 'echo hi'",
      "python3 - <<'PY'\nprint(1)\nPY",
      "python3 -m http.server",
      "node -e 'console.log(1)'",
      "npm test",
      "git commit -m 'bash x.sh'",
      "docker exec app sh /opt/run.sh",
      "/usr/bin/env",
    ];
    for (const command of commands) assert.deepEqual(collectScripts([command], dir), [], command);
  });

  it("reads directly executed files only when they are scripts", () => {
    write("run", "#!/bin/sh\necho direct\n");
    write("binary", Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0]));
    chmodSync(path.join(dir, "run"), 0o755);
    assert.ok(collectScripts(["./run --now"], dir)[0]?.content?.includes("echo direct"));
    assert.deepEqual(collectScripts(["./binary"], dir), []);
  });

  it("explains missing contents and never sends secret files", () => {
    write("prod.env", "KEY=value-to-protect\n");
    const [missing, variable] = collectScripts(["bash nope.sh", 'bash "$DIR/x.sh"'], dir);
    assert.match(missing?.note ?? "", /not found/);
    assert.match(variable?.note ?? "", /built at runtime/);
    const [secret] = collectScripts(["source ./prod.env"], dir);
    assert.equal(secret?.content, undefined);
    assert.match(secret?.note ?? "", /withheld/);
  });

  it("keeps the beginning and end of long scripts and says what was omitted", () => {
    write("long.sh", `echo START\n${"# filler line\n".repeat(2_000)}echo END\n`);
    const content = collectScripts(["bash long.sh"], dir)[0]?.content ?? "";
    assert.ok(content.includes("echo START") && content.includes("echo END"));
    assert.match(content, /characters omitted, not reviewed/);
    assert.ok(content.length < 6_200);
  });

  it("follows workdir and a leading cd", () => {
    assert.equal(resolveCommandDir("/work/app"), "/work/app");
    assert.equal(resolveCommandDir("/work/app", "sub"), "/work/app/sub");
    assert.equal(resolveCommandDir("/work/app", undefined, "cd ../other && bash x.sh"), "/work/other");
    assert.equal(resolveCommandDir("/work/app", undefined, 'cd "$DIR" && bash x.sh'), "/work/app");
  });

  it("lists only existing-looking host paths outside the workspace", () => {
    const outside = (command: string) => findOutsidePaths([command], dir, dir);
    assert.deepEqual(outside("rm -rf /usr/share/some-project"), ["/usr/share/some-project"]);
    assert.deepEqual(outside("rm -rf ~"), ["~"]);
    assert.deepEqual(outside(`cat ${dir}/a.sh ./b.sh src/c.ts > /dev/null`), []);
    assert.deepEqual(outside("/usr/bin/python3 --version"), []);
    assert.deepEqual(outside("awk '/foo/' file"), []);
    assert.deepEqual(outside("curl https://example.com/etc/x"), []);
    assert.deepEqual(outside("docker exec app cat /etc/hosts"), []);
  });
});
