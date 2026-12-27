/**
 * Regression tests for lattice/lessons P2 findings caught by Codex review
 * on PR #5. Each test names the original bug scenario explicitly — the
 * names below must FAIL on the broken pre-fix code and PASS on the fixed
 * code.
 *
 *   P2 #1: reorganize-audit.mjs was running run() at module top level,
 *          so `import { extractLessons } from "./reorganize-audit.mjs"`
 *          (used by promote-audit) leaked stdout, breaking
 *          promote-audit's --json mode.
 *
 *   P2 #2: write-gate.mjs only inspected `git diff --cached --name-only`,
 *          so `git commit -am ...` (which auto-stages modified tracked
 *          files at git-time, AFTER the PreToolUse hook fires) was
 *          invisible to the gate and bypassed it.
 *
 *   P2 #3: not testable here — package.json export `types` condition is
 *          a TypeScript resolution concern; `pnpm typecheck` is the gate.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { evaluateWriteGate, extractCommitMessage } from "../lessons/write-gate.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("lessons/reorganize-audit (P2 #1: ESM import side-effect)", () => {
  it("does NOT execute run() when imported as a module — protects promote-audit JSON output", async () => {
    // Capture stdout while importing. Pre-fix code would `run()` at
    // module load and write to stdout, polluting any importer.
    const originalWrite = process.stdout.write.bind(process.stdout);
    const captured: string[] = [];
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;

    try {
      // Bust the module cache so a fresh import is observed.
      const url = new URL("../lessons/reorganize-audit.mjs", import.meta.url).href + `?t=${Date.now()}`;
      await import(url);
    } finally {
      process.stdout.write = originalWrite;
    }

    const joined = captured.join("");
    expect(joined).toBe("");
  });
});

describe("lessons/promote-audit (P2 #1 end-to-end)", () => {
  it("--json mode emits a single valid JSON document, no reorganize-audit leakage", () => {
    const out = execFileSync(
      "node",
      ["lessons/promote-audit.mjs", "--json"],
      { cwd: repoRoot, encoding: "utf8" },
    );
    // Should parse as JSON without throwing. Pre-fix code emitted the
    // reorganize-audit markdown report first, breaking JSON.parse.
    const parsed = JSON.parse(out);
    expect(typeof parsed).toBe("object");
    expect(parsed).toHaveProperty("threshold");
    expect(Array.isArray(parsed.scored)).toBe(true);
  });
});

describe("lessons/write-gate (P2 #2: git commit -a detection)", () => {
  const baseConfig = {
    rootDoc: "CLAUDE.md",
    cap: { lines: 700, bullets: 130 },
    domains: [],
    auditScopes: ["CLAUDE.md"],
    writeGate: {
      enabled: true,
      // Match anything (so any file in our repo counts as "watched")
      // — the test is about whether the -a detection short-circuits
      // BEFORE the watch-paths check, which it must not.
      watchPaths: ["."],
      requireDocsUpdate: ["^docs/IMPOSSIBLE_TO_TOUCH/"],
      bypassToken: "[no-decision]",
    },
  };

  const cwd = mkdtempSync(resolve(tmpdir(), "write-gate-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });

  beforeAll(() => {
    git("init");
    writeFileSync(resolve(cwd, "code.js"), "original");
    git("add", "code.js");
    git("-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-m", "init");
    writeFileSync(resolve(cwd, "code.js"), "modified");
  });
  afterAll(() => rmSync(cwd, { recursive: true, force: true }));

  const check = (args: string) =>
    evaluateWriteGate({ command: `git commit ${args}`, repoRoot: cwd, config: baseConfig });

  it.each([
    '-am "msg"', '-a -m "msg"', '--all -m "msg"', '-Sa -m "msg"', '-m "msg" -a',
  ])("blocks tracked edits with %s", (args) => {
    expect(check(args)?.block).toBe(true);
  });

  it.each([
    '-m "msg"', "--amend", '-m "drop the -a flag"', "-m 'use --all here'",
    '--message="use --all here"', '-m "msg" -- -a',
    '-am "chore" -m "[no-decision]"', '-a -m chore --message="[no-decision]"',
  ])("allows the commit with %s", (args) => {
    expect(check(args)).toBeNull();
  });
});

describe("lessons/write-gate (issue #6 P2 #3: combined short-flag message)", () => {
  it("keeps quoted flags inside their paragraph and collects later messages", () => {
    const command = 'git commit -m "say \\"-a\\" here" --message=body -m "[no-decision]"';
    expect(extractCommitMessage(command, repoRoot)).toBe('say "-a" here\n\nbody\n\n[no-decision]');
  });

  it("extracts the message carried by a combined -am cluster", () => {
    expect(extractCommitMessage('git commit -am "[no-decision] chore"', repoRoot)).toBe(
      "[no-decision] chore",
    );
  });

  it("extracts the message from other clusters like -im", () => {
    expect(extractCommitMessage("git commit -im single-word", repoRoot)).toBe("single-word");
  });

  it("still extracts a plain -m message", () => {
    expect(extractCommitMessage('git commit -m "plain message"', repoRoot)).toBe("plain message");
  });

  it("still extracts a --message=value long form", () => {
    expect(extractCommitMessage('git commit --message="long msg"', repoRoot)).toBe("long msg");
  });

  it("does NOT treat --amend as carrying a message", () => {
    expect(extractCommitMessage("git commit --amend", repoRoot)).toBe("");
  });
});

describe("lessons/promote-audit (issue #6 P2 #4: import side-effect)", () => {
  it("does NOT execute run() when imported as a module", async () => {
    const originalWrite = process.stdout.write.bind(process.stdout);
    const captured: string[] = [];
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;

    try {
      const url =
        new URL("../lessons/promote-audit.mjs", import.meta.url).href + `?t=${Date.now()}`;
      await import(url);
    } finally {
      process.stdout.write = originalWrite;
    }

    expect(captured.join("")).toBe("");
  });
});
