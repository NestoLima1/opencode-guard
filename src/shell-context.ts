import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSecrets } from "./audit.js";
import { expandHomePath } from "./config.js";
import { SENSITIVE_FILE_PATH_PATTERNS } from "./prefilter.js";

/** A script file run by a shell command: its redacted contents, or a note saying why they are missing. */
export interface ScriptExcerpt {
  readonly path: string;
  readonly content?: string;
  readonly note?: string;
  /** Changes whenever the file changes, so a cached approval never covers an edited script. */
  readonly fingerprint: string;
}

const MAX_SCRIPTS = 3;
const MAX_SCRIPT_BYTES = 256 * 1024;
const SCRIPT_HEAD_CHARS = 4_500;
const SCRIPT_TAIL_CHARS = 1_500;
const MAX_OUTSIDE_PATHS = 8;

const SECRET_FILE_PATTERN = /\.env(?:\.|$)|\.(?:pem|key|p12|pfx)$|credential|secret|id_(?:rsa|ed25519|ecdsa)/i;

/** Per interpreter, the flags that mean "the program is inline or a module", so no script file follows. */
const INTERPRETERS: ReadonlyArray<readonly [RegExp, RegExp]> = [
  [/^(?:ba|z|da|k|a)?sh$/, /^-[a-zA-Z]*[cs]$/],
  [/^python[\d.]*$/, /^-[a-zA-Z]*[cm]$/],
  [/^(?:node|bun|tsx|ts-node)$/, /^(?:-[ep]+|--eval|--print)$/],
  [/^(?:perl|ruby)$/, /^-[a-zA-Z]*e$/],
  [/^php[\d.]*$/, /^-r$/],
  [/^(?:source|\.)$/, /^$/],
];
const WRAPPERS = new Set(["env", "nohup", "time", "exec", "command", "nice", "timeout"]);

/** Splits the first line of a simple command into words, honouring quotes. Not a full shell parser. */
function splitWords(command: string): readonly string[] {
  const words: string[] = [];
  let word: string | undefined;
  let quote = "";
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i]!;
    if (quote) {
      if (char === quote) quote = "";
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      word ??= "";
    } else if (char === "\\" && i + 1 < command.length) {
      i += 1;
      if (command[i] !== "\n") word = (word ?? "") + command[i];
    } else if (char === "\n") {
      break;
    } else if (/\s/.test(char)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else {
      word = (word ?? "") + char;
    }
  }
  if (word !== undefined) words.push(word);
  return words;
}

function expandHome(value: string): string {
  return expandHomePath(value.replace(/^(?:\$HOME|\$\{HOME\})(?=\/|$)/, "~"));
}

function findScript(command: string): { readonly file: string; readonly direct: boolean } | undefined {
  const words = splitWords(command);
  let i = 0;
  while (i < words.length) {
    const word = words[i]!;
    if (/^[A-Za-z_]\w*=/.test(word)) i += 1;
    else if (WRAPPERS.has(path.basename(word)) && i + 1 < words.length) {
      i += 1;
      while (words[i]?.startsWith("-") || (path.basename(word) === "timeout" && /^[\d.]+[smhd]?$/.test(words[i] ?? ""))) i += 1;
    } else break;
  }

  const program = words[i];
  if (!program) return undefined;
  const interpreter = INTERPRETERS.find(([name]) => name.test(path.basename(program)));
  if (!interpreter) return program.includes("/") ? { file: program, direct: true } : undefined;

  for (const word of words.slice(i + 1)) {
    if (word === "-" || interpreter[1].test(word) || /^[<>|&]/.test(word)) return undefined;
    if (!word.startsWith("-")) return { file: word, direct: false };
  }
  return undefined;
}

function readScript(file: string, displayPath: string, direct: boolean): ScriptExcerpt | undefined {
  const missing = (note: string): ScriptExcerpt | undefined =>
    direct ? undefined : { path: displayPath, note, fingerprint: `${file}:${note}` };
  try {
    const real = realpathSync(file);
    const info = statSync(real);
    if (!info.isFile()) return missing("not a regular file; contents not inspected");

    const buffer = Buffer.alloc(Math.min(info.size, MAX_SCRIPT_BYTES));
    const fd = openSync(real, "r");
    try {
      readSync(fd, buffer, 0, buffer.length, 0);
    } finally {
      closeSync(fd);
    }
    // `./program` may be a compiled binary; only files with a shebang are scripts
    if (direct && buffer.toString("latin1", 0, 2) !== "#!") return undefined;

    const digest = createHash("sha256").update(buffer).digest("hex");
    const fingerprint = `${real}:${info.size}:${info.mtimeMs}:${digest}`;
    const sensitive = [file, real].some(
      (item) =>
        SECRET_FILE_PATTERN.test(path.basename(item)) ||
        SENSITIVE_FILE_PATH_PATTERNS.some((rule) => rule.regex.test(item)),
    );
    if (sensitive) return { path: displayPath, note: "looks like a secrets file; contents withheld", fingerprint };
    if (buffer.includes(0)) return { path: displayPath, note: "binary file; contents not inspected", fingerprint };

    const text = redactSecrets(buffer.toString("utf8"));
    const partial = info.size > MAX_SCRIPT_BYTES;
    if (!partial && text.length <= SCRIPT_HEAD_CHARS + SCRIPT_TAIL_CHARS) {
      return { path: displayPath, content: text, fingerprint };
    }
    const omitted = text.length - SCRIPT_HEAD_CHARS - SCRIPT_TAIL_CHARS;
    return {
      path: displayPath,
      content: `${text.slice(0, SCRIPT_HEAD_CHARS)}\n...[${partial ? "large part" : `${omitted} characters`} omitted, not reviewed]...\n${text.slice(-SCRIPT_TAIL_CHARS)}`,
      fingerprint,
    };
  } catch {
    return missing("file not found or unreadable; contents not inspected");
  }
}

/** Working directory of the command: the tool's `workdir`, then a leading `cd dir &&`. */
export function resolveCommandDir(workspaceDir: string, workdir?: string, rawCommand?: string): string {
  const base = path.resolve(workspaceDir || ".", workdir ? expandHome(workdir) : "");
  const cd = rawCommand?.match(/^\s*cd\s+("[^"$`]+"|'[^']+'|[^\s;&|"'$`]+)\s*(?:&&|;|\n)/)?.[1];
  return cd ? path.resolve(base, expandHome(cd.replace(/^["']|["']$/g, ""))) : base;
}

/** Finds script files the commands run (`bash x.sh`, `node x.mjs`, `./x.sh`) and reads them. */
export function collectScripts(commands: readonly string[], commandDir: string): readonly ScriptExcerpt[] {
  const scripts = new Map<string, ScriptExcerpt>();
  for (const command of commands) {
    if (scripts.size >= MAX_SCRIPTS) break;
    const found = findScript(command);
    if (!found) continue;
    const expanded = expandHome(found.file);
    if (/[$`*?]/.test(expanded)) {
      if (!found.direct) {
        const note = "path is built at runtime; contents not inspected";
        scripts.set(found.file, { path: found.file, note, fingerprint: `${found.file}:${note}` });
      }
      continue;
    }
    const file = path.resolve(commandDir, expanded);
    const excerpt = scripts.has(file) ? undefined : readScript(file, found.file, found.direct);
    if (excerpt) scripts.set(file, excerpt);
  }
  return [...scripts.values()];
}

function isScratchOrSystemTool(file: string): boolean {
  const scratch = [os.tmpdir(), "/tmp", "/var/tmp", "/dev"];
  return (
    scratch.some((dir) => file === dir || file.startsWith(`${dir}/`)) ||
    /^\/(?:usr\/(?:local\/)?)?s?bin\//.test(file)
  );
}

/**
 * Lists literal host paths outside the workspace that a shell command mentions. It is a hint for the decision
 * model, not a boundary: variables and paths built at runtime are not seen, and container paths are skipped.
 */
export function findOutsidePaths(
  commands: readonly string[],
  workspaceDir: string,
  commandDir: string,
): readonly string[] {
  if (!workspaceDir) return [];
  const workspace = path.resolve(expandHomePath(workspaceDir));
  const found = new Set<string>();
  for (const command of commands) {
    if (/^\s*docker\s+(?:compose\s+)?(?:exec|run)\b/.test(command)) continue;
    for (const match of command.matchAll(/(?:^|[\s"'=(<>])((?:~|\$HOME\b|\$\{HOME\}|\.\.)(?:\/[^\s"'`;|&<>()$*]*)?|\/[^\s"'`;|&<>()$*]*)/g)) {
      const mention = match[1]!;
      const file = path.resolve(commandDir, expandHome(mention));
      const relative = path.relative(workspace, file);
      if (!relative.startsWith("..") || isScratchOrSystemTool(file)) continue;
      // Drops slashes that are not paths, such as `awk '/foo/'`
      const parent = path.dirname(file);
      if (file !== "/" && !existsSync(file) && (parent === "/" || !existsSync(parent))) continue;
      found.add(mention);
      if (found.size >= MAX_OUTSIDE_PATHS) return [...found];
    }
  }
  return [...found];
}
