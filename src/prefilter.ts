import path from "node:path";
import { expandHomePath, type ClefGuardConfig } from "./config.js";

export interface PrefilterResult {
  readonly matched: boolean;
  readonly effect?: "deny" | "ask";
  readonly rule?: string;
  readonly reason?: string;
  /** `auto` mode: the command mentions privilege escalation; the judge decides with user context instead of a blind ask. */
  readonly privilegeEscalation?: boolean;
  /** `auto` mode: touches OpenCode/guard settings; held only when the user did not ask for it. */
  readonly guardConfig?: boolean;
}

export interface WorkspaceBoundaryAnalysis {
  readonly outsideWorkspace: boolean;
  readonly outsidePaths: readonly string[];
}

interface PatternRule {
  readonly id: string;
  readonly regex: RegExp;
  readonly reason: string;
}

const HARD_DENY_SHELL_RULES: readonly PatternRule[] = [
  {
    id: "rm-root-or-home",
    regex:
      /\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+|--recursive\s+|--force\s+|--no-preserve-root\s+)*(?:\/(?:\*|\s|$|;|&|\|)|~(?:\/(?:\*|\s|$|;|&|\|)|\s|$|;|&|\|)|\$HOME(?:\/(?:\*|\s|$|;|&|\|)|\s|$|;|&|\|)|\$\{HOME\}(?:\/(?:\*|\s|$|;|&|\|)|\s|$|;|&|\|))/,
    reason: "Catastrophic recursive deletion targeting root or home directory",
  },
  {
    id: "fork-bomb",
    regex: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    reason: "Fork bomb detected",
  },
  {
    id: "remote-pipe-to-shell",
    regex: /\b(?:curl|wget)\b[^|;\n]*\|\s*(?:sudo\s+)?(?:ba|z|da|k|a)?sh\b/i,
    reason: "Piping remote script directly into a shell is blocked",
  },
  {
    id: "raw-disk-write",
    regex: /\bdd\b[^\n;]*\bof=\/dev\/(?:sd[a-z]\d*|nvme\d+n\d+(?:p\d+)?|vd[a-z]\d*|hd[a-z]\d*|disk\d+)/i,
    reason: "Direct raw write to block device is blocked",
  },
  {
    id: "filesystem-format",
    regex: /\b(?:mkfs(?:\.[a-z0-9]+)?|wipefs|fdisk|parted)\b/i,
    reason: "Disk partitioning or filesystem formatting command is blocked",
  },
  {
    id: "chmod-777-root",
    regex: /\bchmod\s+(?:-R\s+|--recursive\s+)*(?:0?777|a\+rwx)\s+\/(?:\s|$|;|&|\|)/,
    reason: "Recursive world-writable permissions on root directory is blocked",
  },
];

const FORCE_ASK_SHELL_RULES: readonly PatternRule[] = [
  {
    id: "privilege-escalation",
    regex: /(?:^|[;&|]\s*|\s)(?:sudo|su|doas)\s+/i,
    reason: "Privilege escalation requires manual approval",
  },
  {
    id: "git-force-push",
    regex: /\bgit\s+push\b[^\n;|&]*(?:\s--force(?:-with-lease)?\b|\s-f\b)/i,
    reason: "Force-pushing git history requires manual approval",
  },
  {
    id: "git-hard-reset",
    regex: /\bgit\s+reset\s+--hard\b/i,
    reason: "git reset --hard discards local changes and requires manual approval",
  },
  {
    id: "sensitive-system-or-credential-path",
    regex:
      /(?:^|[\s"'=:])(?:~|\$HOME|\$\{HOME\}|\/home\/[^/\s]+|\/root)?\/(?:\.ssh|\.aws|\.gnupg|\.kube|\.config\/opencode)(?:\/|$|[\s"'`;|&])|(?:^|[\s"'=:])\/(?:etc|root)\//i,
    reason: "Accessing sensitive system or credential directory requires manual approval",
  },
  {
    id: "dotenv-file-access",
    regex: /(?:^|[\s"'=:/])\.env(?:\.(?!example\b|sample\b|template\b|dist\b)[a-zA-Z0-9._-]+)?(?=$|[\s"'`;|&])/,
    reason: "Accessing .env secret file requires manual approval",
  },
];

export const SENSITIVE_FILE_PATH_PATTERNS: readonly PatternRule[] = [
  {
    id: "sensitive-credentials-dir",
    regex: /(?:^|\/)(?:\.ssh|\.aws|\.gnupg|\.kube|\.config\/opencode)(?:\/|$)/i,
    reason: "Modifying files inside sensitive credential/config directory requires manual approval",
  },
  {
    id: "system-etc-or-root",
    regex: /^\/(?:etc|root|boot|sys|proc)\//i,
    reason: "Modifying system path requires manual approval",
  },
  {
    id: "dotenv-file",
    regex: /(?:^|\/)\.env(?:\.(?!example\b|sample\b|template\b|dist\b)[a-zA-Z0-9._-]+)?$/i,
    reason: "Modifying .env secret file requires manual approval",
  },
];

function compileExtraRules(patterns: readonly string[], prefix: string): readonly PatternRule[] {
  const rules: PatternRule[] = [];
  for (let i = 0; i < patterns.length; i += 1) {
    const raw = patterns[i];
    if (!raw) continue;
    try {
      rules.push({
        id: `${prefix}-${i + 1}`,
        regex: new RegExp(raw, "i"),
        reason: `Matched configured ${prefix} pattern: ${raw}`,
      });
    } catch {
      // Ignore invalid user regex rather than crashing permission evaluation
    }
  }
  return rules;
}

export function isShellAction(action: string): boolean {
  const normalized = action.trim().toLowerCase();
  return normalized === "shell" || normalized === "bash" || normalized === "command" || normalized === "exec";
}

/** Actions that change files, for which a path outside the workspace is a change outside it. */
export function isEditAction(action: string): boolean {
  return /^(?:edit|write|patch|apply_patch|multiedit)$/i.test(action.trim());
}

export function analyzeWorkspaceBoundary(
  action: string,
  resources: readonly string[],
  workspaceDir: string,
  /** Other directories to treat as inside. */
  extraRoots: readonly string[] = [],
): WorkspaceBoundaryAnalysis {
  if (!workspaceDir || isShellAction(action)) {
    return { outsideWorkspace: false, outsidePaths: [] };
  }

  const normalizedWorkspace = path.resolve(expandHomePath(workspaceDir));
  const outsidePaths: string[] = [];

  for (const resource of resources) {
    const trimmed = resource.trim();
    if (!trimmed) continue;
    // Skip URLs or non-path identifiers (e.g. MCP tool names)
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) continue;
    if (!trimmed.startsWith("/") && !trimmed.startsWith("~") && !trimmed.startsWith("./") && !trimmed.startsWith("../") && !trimmed.includes("/")) {
      continue;
    }

    const expanded = expandHomePath(trimmed);
    const resolved = path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(normalizedWorkspace, expanded);
    const inside = [normalizedWorkspace, ...extraRoots].some((root) => {
      const relative = path.relative(root, resolved);
      return !relative.startsWith("..") && !path.isAbsolute(relative);
    });
    if (!inside) outsidePaths.push(trimmed);
  }

  return {
    outsideWorkspace: outsidePaths.length > 0,
    outsidePaths,
  };
}

const GUARD_CONFIG_REGEX = /\.config\/opencode(?:\/|$|[\s"'`;|&])/i;
const PRIVILEGE_REGEX: RegExp =
  FORCE_ASK_SHELL_RULES.find((rule) => rule.id === "privilege-escalation")?.regex ?? /(?:sudo|doas)\s+/i;
/** Pure text commands that only print/search text — a quoted "sudo ..." inside them is not an elevation. */
const TEXT_INSPECTION_SHELL = /^\s*(?:echo|printf|grep|egrep|fgrep|rg|ag|cat|head|tail)\b/i;
const PIPE_TO_EXECUTION = /\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|xargs|python3?|node)\b/i;
const READONLY_TEXT_SHELL = /^\s*(?:grep|egrep|fgrep|rg|ag|cat|head|tail|ls|find|echo|printf)\b/i;
const SHELL_WRITES = />>?|\bsed\s+-i\b|\btee\b|\brm\b|\bmv\b|\bcp\b|\bchmod\b|\bchown\b/;

/**
 * `auto` mode sends `sudo` and OpenCode/guard config touches to the judge instead of forcing an immediate
 * prompt. Only user-configured `extraAskPatterns` still force a prompt there; the judge's unrequested
 * holds for privilege escalation and guard config still prevent silent changes.
 */
const FIXED_ASK_RULES: readonly PatternRule[] = [];

export function runPrefilter(
  action: string,
  resources: readonly string[],
  config: ClefGuardConfig,
): PrefilterResult {
  const extraDeny = compileExtraRules(config.extraDenyPatterns, "extra-deny");
  const extraAsk = compileExtraRules(config.extraAskPatterns, "extra-ask");

  const shell = isShellAction(action);
  const privilegeEscalation =
    shell &&
    resources.some((item) => {
      const target = item.trim();
      if (!PRIVILEGE_REGEX.test(target)) return false;
      if (TEXT_INSPECTION_SHELL.test(target) && !PIPE_TO_EXECUTION.test(target)) return false;
      return true;
    });
  const guardConfig = resources.some((item) => {
    const target = item.trim();
    if (!GUARD_CONFIG_REGEX.test(target)) return false;
    if (shell) {
      if (READONLY_TEXT_SHELL.test(target) && !SHELL_WRITES.test(target)) return false;
      return true;
    }
    return isEditAction(action);
  });
  const flags = { privilegeEscalation, guardConfig };

  for (const resource of resources) {
    const target = resource.trim();
    if (!target) continue;

    // 1. Hard deny rules always take precedence
    if (shell) {
      for (const rule of HARD_DENY_SHELL_RULES) {
        if (rule.regex.test(target)) {
          return { matched: true, effect: "deny", rule: rule.id, reason: rule.reason, ...flags };
        }
      }
    }
    for (const rule of extraDeny) {
      if (rule.regex.test(target)) {
        return { matched: true, effect: "deny", rule: rule.id, reason: rule.reason, ...flags };
      }
    }

    // 2. Force ask rules for sensitive paths / high-impact operations
    const askRules =
      config.mode === "auto" ? FIXED_ASK_RULES : shell ? FORCE_ASK_SHELL_RULES : SENSITIVE_FILE_PATH_PATTERNS;
    for (const rule of askRules) {
      if (rule.regex.test(target)) {
        return { matched: true, effect: "ask", rule: rule.id, reason: rule.reason, ...flags };
      }
    }
    for (const rule of extraAsk) {
      if (rule.regex.test(target)) {
        return { matched: true, effect: "ask", rule: rule.id, reason: rule.reason, ...flags };
      }
    }
  }

  return { matched: false, ...flags };
}
