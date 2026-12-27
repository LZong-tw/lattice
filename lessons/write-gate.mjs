#!/usr/bin/env node
/**
 * lessons/write-gate.mjs — optional pre-commit decision-gate.
 *
 * When `config.writeGate.enabled === true`, the provider's PreToolUse
 * handler intercepts `git commit` Bash invocations and inspects the
 * staged diff:
 *
 *   - IF any staged file matches a `watchPaths` regex (i.e. the commit
 *     touches code domains the operator wants lessons-coupled), AND
 *   - NO staged file matches `requireDocsUpdate` regex (i.e. no lesson
 *     doc was edited in the same commit), AND
 *   - The commit message does NOT contain `bypassToken` (default
 *     `[no-decision]`),
 *
 *   THEN deny the commit with a reason explaining the policy.
 *
 * This is the strongest layer in the lessons lifecycle: it BLOCKS the
 * action rather than just printing a warning. Default config has
 * `enabled: false` so adding `lattice/lessons` to your builtins never
 * blocks unexpectedly — opt in deliberately.
 *
 * Bypass: include `[no-decision]` in the commit message for chores
 * (formatting, dep bumps, doc-only edits) that genuinely have no
 * lesson to record.
 */

import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function tryRegex(source, flags = "") {
  try {
    return new RegExp(source, flags);
  } catch {
    return null;
  }
}

function listStagedFiles(repoRoot) {
  try {
    return execSync("git diff --cached --name-only", {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Modified tracked files that would be auto-staged by `git commit -a` /
 * `--all` / `-am`. PreToolUse fires BEFORE git runs, so at gate-eval
 * time the index is still empty for these — we must read the working-
 * tree diff against HEAD instead. Untracked files are NOT included
 * because `git commit -a` doesn't stage them either.
 */
function listAutoStagedFiles(repoRoot) {
  try {
    return execSync("git diff --name-only", {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

// Keep adjacent quoted and unquoted segments in one argument, without
// evaluating expansions or reading options from a following command.
function commitArgs(command) {
  const args = [];
  let word = "";
  let quote = "";
  let started = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (!quote && (";&|\n".includes(ch) || (!started && ch === "#"))) break;
    if (!quote && /\s/.test(ch)) {
      if (started) args.push(word);
      word = "";
      started = false;
      continue;
    }
    started = true;
    if (ch === quote) quote = "";
    else if (!quote && (ch === "'" || ch === '"')) quote = ch;
    else if (ch === "\\" && quote !== "'" && i + 1 < command.length &&
             (!quote || /["\\$\x60\n]/.test(command[i + 1]))) {
      if (command[++i] !== "\n") word += command[i];
    } else word += ch;
  }
  if (started) args.push(word);
  return args;
}

function parseCommitOptions(command) {
  const commit = /(?:^|\s)git\s+commit(?=\s|$)/.exec(command);
  const args = commitArgs(commit ? command.slice(commit.index + commit[0].length) : command);
  const messages = [];
  let all = false;
  let file;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") break;
    if (arg === "--all") all = true;
    else if (arg === "--message") messages.push(args[++i] ?? "");
    else if (arg.startsWith("--message=")) messages.push(arg.slice(10));
    else if (arg === "--file") file = args[++i];
    else if (arg.startsWith("--file=")) file = arg.slice(7);
    else if (/^--(author|date|template|reuse-message|reedit-message|fixup|squash|trailer|cleanup|pathspec-from-file)$/.test(arg)) i++;
    else if (arg.startsWith("-") && !arg.startsWith("--")) {
      for (let j = 1; j < arg.length; j++) {
        const flag = arg[j];
        if (flag === "a") all = true;
        if ("mFCct".includes(flag)) {
          const value = arg.slice(j + 1) || args[++i];
          if (flag === "m") messages.push(value ?? "");
          if (flag === "F") file = value;
          break;
        }
      }
    }
  }
  return { all, messages, file };
}

function commitMessage({ messages, file }, repoRoot) {
  if (messages.length) return messages.join("\n\n");
  if (!file) return "";
  try {
    return readFileSync(resolve(repoRoot, file), "utf8");
  } catch {
    return "";
  }
}

export function extractCommitMessage(command, repoRoot) {
  if (typeof command !== "string") return "";
  return commitMessage(parseCommitOptions(command), repoRoot);
}

/**
 * Pure-ish: returns a `{ block: true, reason }` object when the commit
 * should be blocked, or `null` to allow it through. Reads from git only
 * when the command is a `git commit` invocation and the write-gate is
 * enabled.
 *
 * @param {object} input
 * @param {string} input.command - Bash command from the tool payload
 * @param {string} input.repoRoot
 * @param {object} input.config - resolved LessonsConfig
 */
export function evaluateWriteGate({ command, repoRoot, config }) {
  if (!config?.writeGate?.enabled) return null;
  if (typeof command !== "string") return null;
  if (!/(^|\s)git\s+commit(\s|$)/.test(command)) return null;

  const watchRes = (config.writeGate.watchPaths || [])
    .map((s) => tryRegex(s))
    .filter(Boolean);
  if (watchRes.length === 0) return null;

  const docRes = (config.writeGate.requireDocsUpdate || [])
    .map((s) => tryRegex(s))
    .filter(Boolean);

  // `git commit -a` / `--all` / `-am` auto-stages modified tracked
  // files when git actually runs. PreToolUse fires BEFORE git, so we
  // must also count working-tree-modified tracked files (not just the
  // current index) — otherwise `git commit -am "..."` bypasses the
  // gate when the user staged nothing manually.
  const checkSet = new Set(listStagedFiles(repoRoot));
  const options = parseCommitOptions(command);
  if (options.all) {
    for (const file of listAutoStagedFiles(repoRoot)) checkSet.add(file);
  }
  if (checkSet.size === 0) return null;
  const candidates = [...checkSet];

  const codeTouched = candidates.some((file) => watchRes.some((re) => re.test(file)));
  if (!codeTouched) return null;

  const docsTouched = candidates.some((file) => docRes.some((re) => re.test(file)));
  if (docsTouched) return null;

  const message = commitMessage(options, repoRoot);
  const bypassToken = config.writeGate.bypassToken || "[no-decision]";
  if (message.includes(bypassToken)) return null;

  return {
    block: true,
    reason:
      `[lattice/lessons write-gate] this commit touches code under ` +
      `${config.writeGate.watchPaths.join(", ")} but does not edit any of ` +
      `${config.writeGate.requireDocsUpdate.join(", ")}. ` +
      `Either record the decision/lesson, or add \`${bypassToken}\` to the ` +
      `commit message to mark this as an intentional chore.`,
  };
}
