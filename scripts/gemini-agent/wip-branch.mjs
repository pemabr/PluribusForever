/**
 * Per-Issue WIP Branch & In-Branch Handoff State Manager
 *
 * Allows the autonomous solver to:
 * 1. Work on an isolated branch `ai/issue-<N>` instead of mutating `main` directly.
 * 2. Persist partial valid Lua edits + `.ai-wip/handoff.json` onto `ai/issue-<N>` whenever
 *    free-tier quota is exhausted mid-fix or the soft workflow time limit is reached.
 * 3. Resume seamlessly on the next run (after quota reset or fresh runner handoff) with
 *    all previously located files, partial edits, git diff, and validation feedback intact.
 * 4. Remove `.ai-wip/` completely BEFORE merging `ai/issue-<N>` into `main` so temporary
 *    coordination files NEVER land on `main`.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

export const WIP_DIR_NAME = ".ai-wip";
export const WIP_HANDOFF_REL = ".ai-wip/handoff.json";

export function getWipBranchName(issueNumber) {
  const num = Number(issueNumber);
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`Invalid issue number for WIP branch: ${issueNumber}`);
  }
  return `ai/issue-${num}`;
}

export function writeWipHandoffFile(repoRoot, payload) {
  const filePath = path.join(repoRoot, WIP_HANDOFF_REL);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const normalized = {
    version: 1,
    issueNumber: Number(payload.issueNumber) || 0,
    branch: String(payload.branch || ""),
    targetFiles: Array.isArray(payload.targetFiles) ? payload.targetFiles.slice(0, 8) : [],
    completedFreeAttempts: Math.max(0, Number(payload.completedFreeAttempts) || 0),
    completedPaidAttempts: Math.max(0, Number(payload.completedPaidAttempts) || 0),
    handoffCount: Math.max(0, Number(payload.handoffCount) || 0),
    phase: payload.phase === "paid_neon" ? "paid_neon" : "free",
    pauseReason: String(payload.pauseReason || "checkpoint"),
    lastModelUsed: String(payload.lastModelUsed || ""),
    lastPlanSummary: String(payload.lastPlanSummary || "").slice(0, 1200),
    lastValidationFeedback: String(payload.lastValidationFeedback || "").slice(0, 3500),
    partialEditsApplied: Array.isArray(payload.partialEditsApplied)
      ? [...new Set(payload.partialEditsApplied.filter((f) => typeof f === "string"))]
      : [],
    notes: String(payload.notes || "").slice(0, 1500),
    savedAt: new Date().toISOString(),
  };
  fs.writeFileSync(filePath, JSON.stringify(normalized, null, 2) + "\n", "utf8");
  return normalized;
}

export function readWipHandoffFile(repoRoot) {
  const filePath = path.join(repoRoot, WIP_HANDOFF_REL);
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!raw || typeof raw !== "object") return null;
    return {
      issueNumber: Number(raw.issueNumber) || 0,
      branch: String(raw.branch || ""),
      targetFiles: Array.isArray(raw.targetFiles) ? raw.targetFiles.filter((f) => typeof f === "string") : [],
      completedFreeAttempts: Math.max(0, Number(raw.completedFreeAttempts) || 0),
      completedPaidAttempts: Math.max(0, Number(raw.completedPaidAttempts) || 0),
      handoffCount: Math.max(0, Number(raw.handoffCount) || 0),
      phase: raw.phase === "paid_neon" ? "paid_neon" : "free",
      pauseReason: String(raw.pauseReason || ""),
      lastModelUsed: String(raw.lastModelUsed || ""),
      lastPlanSummary: String(raw.lastPlanSummary || ""),
      lastValidationFeedback: String(raw.lastValidationFeedback || ""),
      partialEditsApplied: Array.isArray(raw.partialEditsApplied)
        ? raw.partialEditsApplied.filter((f) => typeof f === "string")
        : [],
      notes: String(raw.notes || ""),
      savedAt: String(raw.savedAt || ""),
    };
  } catch {
    return null;
  }
}

export function removeWipArtifacts(repoRoot) {
  const dirPath = path.join(repoRoot, WIP_DIR_NAME);
  if (fs.existsSync(dirPath)) {
    fs.rmSync(dirPath, { recursive: true, force: true });
    return true;
  }
  return false;
}

function runGit(repoRoot, args, { allowFailure = false } = {}) {
  try {
    return execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    if (allowFailure) return null;
    const stderr = err.stderr ? String(err.stderr).trim() : err.message;
    throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  }
}

/**
 * Checks out or creates the isolated WIP branch `ai/issue-<N>`.
 * If `origin/ai/issue-<N>` already exists from an earlier paused run, fetches & resumes it
 * and merges latest `origin/main` if clean so the solver continues right where it left off.
 */
export function prepareIssueWipBranch(repoRoot, issueNumber, { baseBranch = "main" } = {}) {
  const branch = getWipBranchName(issueNumber);
  const hasOrigin = runGit(repoRoot, ["remote", "get-url", "origin"], { allowFailure: true }) !== null;

  let resumedFromRemote = false;
  let syncedWithBase = true;

  if (hasOrigin) {
    const remoteExists =
      runGit(repoRoot, ["ls-remote", "--exit-code", "--heads", "origin", branch], { allowFailure: true }) !== null;

    if (remoteExists) {
      runGit(repoRoot, ["fetch", "origin", `${branch}:refs/remotes/origin/${branch}`]);
      runGit(repoRoot, ["checkout", "-B", branch, `origin/${branch}`]);
      resumedFromRemote = true;

      // Sync latest main into the resumed WIP branch if it merges cleanly
      const mergeOut = runGit(repoRoot, ["merge", "--no-edit", `origin/${baseBranch}`], { allowFailure: true });
      if (mergeOut === null) {
        runGit(repoRoot, ["merge", "--abort"], { allowFailure: true });
        syncedWithBase = false;
      }
    } else {
      runGit(repoRoot, ["checkout", "-B", branch, "HEAD"]);
    }
  } else {
    // Local repo without origin (e.g. unit tests)
    const localExists = runGit(repoRoot, ["rev-parse", "--verify", `refs/heads/${branch}`], { allowFailure: true }) !== null;
    if (localExists) {
      runGit(repoRoot, ["checkout", branch]);
      resumedFromRemote = true;
    } else {
      runGit(repoRoot, ["checkout", "-B", branch, "HEAD"]);
    }
  }

  const handoff = readWipHandoffFile(repoRoot);
  return {
    branch,
    resumedFromRemote,
    syncedWithBase,
    handoff,
  };
}

/**
 * Lists all repository-relative files changed on the current WIP branch compared to baseRef
 * (including uncommitted working tree edits), excluding `.ai-wip/` and `.ai-state/`.
 */
export function listWipChangedFiles(repoRoot, baseRef = "origin/main") {
  const effectiveBase =
    runGit(repoRoot, ["rev-parse", "--verify", baseRef], { allowFailure: true }) !== null
      ? baseRef
      : runGit(repoRoot, ["rev-parse", "--verify", "main"], { allowFailure: true }) !== null
      ? "main"
      : "HEAD";

  const committed = runGit(repoRoot, ["diff", "--name-only", `${effectiveBase}...HEAD`], { allowFailure: true }) || "";
  const working = runGit(repoRoot, ["diff", "--name-only"], { allowFailure: true }) || "";
  const untracked =
    runGit(repoRoot, ["ls-files", "--others", "--exclude-standard"], { allowFailure: true }) || "";

  const set = new Set();
  for (const chunk of [committed, working, untracked]) {
    for (const line of chunk.split(/\r?\n/)) {
      const f = line.trim().replace(/\\/g, "/");
      if (!f) continue;
      if (
        f.startsWith(`${WIP_DIR_NAME}/`) ||
        f.startsWith(".ai-state/") ||
        f.startsWith("node_modules/") ||
        f.includes("/node_modules/") ||
        f.startsWith("dist-release/") ||
        f === "package-lock.json" ||
        f.endsWith("/package-lock.json")
      ) {
        continue;
      }
      if (!f.startsWith("Pluribus") && !f.startsWith("tools/")) continue;
      set.add(f);
    }
  }
  return [...set];
}

/**
 * Returns a concise diff of partial addon/tool changes already present on the WIP branch
 * so the resumed solver sees exactly what was already changed.
 */
export function getWipBranchDiffSummary(repoRoot, baseRef = "origin/main", maxChars = 12_000) {
  const effectiveBase =
    runGit(repoRoot, ["rev-parse", "--verify", baseRef], { allowFailure: true }) !== null
      ? baseRef
      : runGit(repoRoot, ["rev-parse", "--verify", "main"], { allowFailure: true }) !== null
      ? "main"
      : null;
  if (!effectiveBase) return "";

  const diff =
    runGit(repoRoot, ["diff", effectiveBase, "--", ":(exclude).ai-wip", ":(exclude).ai-state"], {
      allowFailure: true,
    }) || "";
  if (!diff) return "";
  if (diff.length <= maxChars) return diff;
  return diff.slice(0, maxChars) + "\n... [WIP DIFF TRUNCATED] ...\n";
}
