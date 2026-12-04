import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Type } from "@google/genai";
import {
  getModelCatalog,
  isPaidModelExhausted,
  loadBudgetState,
  saveBudgetState,
  shouldRunEndOfDaySweep,
  formatBudgetMarkdown,
} from "./budget.mjs";
import {
  createGeminiClient,
  createPaidGeminiClient,
  generateWithBudget,
  generateWithPaidModel,
} from "./gemini-client.mjs";
import { createGitHubClient } from "./github-api.mjs";
import { rankIssuesForWork } from "./router.mjs";
import {
  DEFAULT_FREE_MAX_ATTEMPTS,
  DEFAULT_MAX_HANDOFFS,
  DEFAULT_MIN_ATTEMPT_HEADROOM_MIN,
  DEFAULT_PAID_MAX_ATTEMPTS,
  DEFAULT_SOFT_TIMEOUT_MIN,
  DEFAULT_STALE_LOCK_MIN,
  allowPaidEscalationForIssue,
  decideNextSolvePhase,
  findStaleInProgressIssues,
  formatSolverCheckpointComment,
  getTimeBudgetStatus,
  parseSolverCheckpoint,
} from "./checkpoint.mjs";
import {
  WIP_HANDOFF_REL,
  getWipBranchDiffSummary,
  listWipChangedFiles,
  prepareIssueWipBranch,
  removeWipArtifacts,
  writeWipHandoffFile,
} from "./wip-branch.mjs";
import { ADDON_DIRS, validateWorkspaceFiles } from "./lua-validator.mjs";
import { applyEditsAtomically, isAllowedEditPath } from "./patcher.mjs";
import {
  bumpAllAddonVersions,
  chooseBumpTypeFromLabels,
  chooseReleaseChannel,
  readCurrentSuiteVersion,
  VALID_CHANNELS,
} from "./version.mjs";
import { runWowSimulation } from "../../tools/wow-simulator/run_wow_sim.mjs";
import { runCurseForgeComplianceAudit } from "../../tools/curseforge-compliance/check_curseforge_compliance.mjs";

const AGENT_MARKER = "<!-- pluribus-gemini-agent -->";
const REPO_ROOT = path.resolve(process.env.REPO_ROOT || process.cwd());
const ACTIVE_ISSUE_FILE = process.env.ACTIVE_ISSUE_FILE || path.resolve(".ai-state/active-issue.txt");
const RUN_STARTED_AT_MS = Date.now();

const LOCATE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    files: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: "Up to 8 repository-relative file paths inside Pluribus* addon directories or tools/ that need to be read or modified.",
    },
    plan: {
      type: Type.STRING,
      description: "Brief 1-2 sentence investigation plan.",
    },
  },
  required: ["files", "plan"],
};

const PATCH_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    summary: {
      type: Type.STRING,
      description: "Concise summary of the root cause and fix implemented (for commit message & issue reply).",
    },
    changelogEntry: {
      type: Type.STRING,
      description: "Single concise bullet line for CurseForge release notes.",
    },
    recommendedChannel: {
      type: Type.STRING,
      description:
        "Recommended release channel: 'alpha' for new features/refactors/risky changes, 'beta' for standard bugfixes needing verification, 'release' ONLY for tiny low-risk surgical hotfixes.",
    },
    recommendedBump: {
      type: Type.STRING,
      description: "Recommended SemVer bump: 'patch', 'minor', or 'major'.",
    },
    breakingChange: {
      type: Type.BOOLEAN,
      description: "True only if this edit breaks SavedVariables format, comms protocol, or addon APIs.",
    },
    cannotSolveReason: {
      type: Type.STRING,
      description: "Empty string if solved. Non-empty explanation ONLY if this issue truly cannot be solved via code edits.",
    },
    edits: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          path: { type: Type.STRING, description: "Relative file path inside Pluribus* or tools/" },
          mode: { type: Type.STRING, description: "'replace' for exact search/replace or 'create' for new file" },
          search: { type: Type.STRING, description: "Exact verbatim multi-line substring to find (required when mode='replace')" },
          replace: { type: Type.STRING, description: "Replacement text (required when mode='replace')" },
          content: { type: Type.STRING, description: "Full file content (required when mode='create')" },
        },
        required: ["path", "mode"],
      },
    },
  },
  required: ["summary", "changelogEntry", "recommendedChannel", "recommendedBump", "breakingChange", "cannotSolveReason", "edits"],
};

function setOutput(key, value) {
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${String(value).replace(/\r?\n/g, " ")}\n`, "utf8");
  }
}

function appendSummary(md) {
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n\n", "utf8");
  }
}

function writeActiveIssueMarker(issueNumber) {
  try {
    fs.mkdirSync(path.dirname(ACTIVE_ISSUE_FILE), { recursive: true });
    fs.writeFileSync(ACTIVE_ISSUE_FILE, String(issueNumber), "utf8");
  } catch {
    // Non-fatal
  }
}

function clearActiveIssueMarker() {
  try {
    if (fs.existsSync(ACTIVE_ISSUE_FILE)) fs.unlinkSync(ACTIVE_ISSUE_FILE);
  } catch {
    // Non-fatal
  }
}

function readActiveIssueMarker() {
  try {
    if (fs.existsSync(ACTIVE_ISSUE_FILE)) {
      const n = Number(fs.readFileSync(ACTIVE_ISSUE_FILE, "utf8").trim());
      return Number.isFinite(n) && n > 0 ? n : 0;
    }
  } catch {
    // Ignore
  }
  return 0;
}

function listRepoAddonFiles() {
  const results = [];
  const walk = (dirRel) => {
    const abs = path.join(REPO_ROOT, dirRel);
    if (!fs.existsSync(abs)) return;
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "__pycache__" || entry.name === "node_modules") continue;
      const rel = `${dirRel}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(rel);
      } else if (/\.(lua|toc|xml|py)$/i.test(entry.name) && isAllowedEditPath(rel)) {
        const sz = fs.statSync(path.join(REPO_ROOT, rel)).size;
        // Skip massive generated data dumps (> 400KB) from automatic code manifest
        if (sz <= 400_000) {
          results.push({ path: rel, bytes: sz });
        }
      }
    }
  };
  for (const addon of ADDON_DIRS) {
    if (addon === "PluribusDB") continue; // Generated locally on PC & pushed via main
    walk(addon);
  }
  if (fs.existsSync(path.join(REPO_ROOT, "tools"))) walk("tools");
  return results;
}

function readFilesContext(filePaths, maxTotalChars = 110_000) {
  const blocks = [];
  let used = 0;
  for (const rel of filePaths) {
    if (!isAllowedEditPath(rel)) continue;
    const abs = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    let content = fs.readFileSync(abs, "utf8");
    const budget = Math.max(8_000, maxTotalChars - used);
    if (content.length > budget) {
      content = content.slice(0, budget) + "\n-- [TRUNCATED FOR TOKEN BUDGET] --\n";
    }
    blocks.push(`=== FILE: ${rel} ===\n${content}\n=== END FILE: ${rel} ===`);
    used += content.length;
    if (used >= maxTotalChars) break;
  }
  return blocks.join("\n\n");
}

function extractLabelMeta(issue) {
  const names = (issue.labels || []).map((l) => (typeof l === "string" ? l : l.name).toLowerCase());
  const priority =
    names.find((n) => n.startsWith("priority:"))?.slice(9) || "medium";
  const complexity = Number(names.find((n) => n.startsWith("complexity:"))?.slice(11)) || 3;
  const addons = (issue.labels || [])
    .map((l) => (typeof l === "string" ? l : l.name))
    .filter((n) => n.startsWith("addon:"))
    .map((n) => n.slice(6));
  return { priority, complexity, addons };
}

function runExtraToolChecks(changedFiles) {
  const errors = [];
  const pyFiles = changedFiles.filter((f) => f.endsWith(".py"));
  if (pyFiles.length > 0) {
    try {
      execFileSync("python3", ["-m", "py_compile", ...pyFiles], { cwd: REPO_ROOT, stdio: "pipe" });
    } catch (err) {
      errors.push(`Python compile failed: ${err.stderr?.toString() || err.message}`);
    }
  }
  const hasAddonChanges = changedFiles.some((f) => f.startsWith("Pluribus"));
  if (hasAddonChanges) {
    const cf = runCurseForgeComplianceAudit(REPO_ROOT, { quiet: true });
    if (!cf.ok) {
      errors.push(...cf.errors.slice(0, 10).map((e) => `CurseForge compliance: ${e}`));
    }
    const sim = runWowSimulation(REPO_ROOT, { quiet: true });
    if (!sim.ok) {
      errors.push(...sim.failures.slice(0, 10).map((e) => `WoW simulator: ${e}`));
    }
  }
  return errors;
}

/**
 * Reclaims stale `status:ai-in-progress` locks left behind by crashed, timed-out, or cancelled runs
 * so no issue is ever permanently abandoned.
 */
async function recoverStaleLocks(gh, { explicitIssueNumber = 0, staleThresholdMin = DEFAULT_STALE_LOCK_MIN } = {}) {
  let reclaimed = 0;

  if (explicitIssueNumber > 0) {
    try {
      const iss = await gh.getIssue(explicitIssueNumber);
      if (iss && iss.state === "open" && !iss.pull_request) {
        const labels = new Set((iss.labels || []).map((l) => l.name.toLowerCase()));
        if (labels.has("status:ai-in-progress")) {
          await gh.removeLabel(explicitIssueNumber, "status:ai-in-progress");
          if (!labels.has("status:ai-blocked") && !labels.has("status:needs-info")) {
            await gh.ensureLabel("status:ready-for-ai", "0e8a16", "Ready for autonomous Gemini solver");
            await gh.addLabels(explicitIssueNumber, ["status:ready-for-ai"]);
          }
          await gh.addComment(
            explicitIssueNumber,
            `${AGENT_MARKER}\nReleased \`status:ai-in-progress\` lock after workflow interruption/timeout so this issue remains queued for automatic retry.`
          );
          reclaimed++;
          console.log(`[Recovery] Released interrupted lock on issue #${explicitIssueNumber}`);
        }
      }
    } catch (err) {
      console.warn(`[Recovery] Could not release lock on #${explicitIssueNumber}: ${err.message}`);
    }
  }

  try {
    const openIssues = await gh.listOpenIssues();
    const staleList = findStaleInProgressIssues(openIssues, Date.now(), staleThresholdMin * 60_000);
    for (const { issue, ageMin } of staleList) {
      if (issue.number === explicitIssueNumber) continue;
      await gh.removeLabel(issue.number, "status:ai-in-progress");
      await gh.ensureLabel("status:ready-for-ai", "0e8a16", "Ready for autonomous Gemini solver");
      await gh.addLabels(issue.number, ["status:ready-for-ai"]);
      await gh.addComment(
        issue.number,
        `${AGENT_MARKER}\nAutomatically reclaimed stale \`status:ai-in-progress\` lock (untouched for ${ageMin} min) and returned issue to \`status:ready-for-ai\` queue.`
      );
      reclaimed++;
      console.log(`[Recovery] Reclaimed stale issue #${issue.number} (${ageMin}m old)`);
    }
  } catch (err) {
    console.warn(`[Recovery] Stale issue scan failed: ${err.message}`);
  }

  return reclaimed;
}

async function solveIssue({
  ai,
  paidAi,
  gh,
  budgetState,
  issue,
  manifest,
  promoteChannel = "",
  forcePaidNeon = false,
}) {
  const { priority, complexity, addons } = extractLabelMeta(issue);
  const softBudgetMs = Math.max(10, Number(process.env.SOLVER_SOFT_TIMEOUT_MIN || DEFAULT_SOFT_TIMEOUT_MIN)) * 60_000;
  const minHeadroomMs = Math.max(3, Number(process.env.SOLVER_MIN_HEADROOM_MIN || DEFAULT_MIN_ATTEMPT_HEADROOM_MIN)) * 60_000;
  const freeMaxAttempts = Math.max(1, Number(process.env.SOLVER_FREE_MAX_ATTEMPTS || DEFAULT_FREE_MAX_ATTEMPTS));
  const paidMaxAttempts = Math.max(1, Number(process.env.SOLVER_PAID_MAX_ATTEMPTS || DEFAULT_PAID_MAX_ATTEMPTS));
  const maxHandoffs = Math.max(1, Number(process.env.SOLVER_MAX_HANDOFFS || DEFAULT_MAX_HANDOFFS));
  const paidModelId = String(process.env.GEMINI_PAID_MODEL || "gemini-4-neon").trim();

  // Open or resume isolated WIP branch `ai/issue-<N>` so partial work & `.ai-wip/handoff.json` never pollute `main`
  const branchInfo = prepareIssueWipBranch(REPO_ROOT, issue.number, { baseBranch: "main" });
  const wipBranch = branchInfo.branch;
  console.log(
    `[Solver] Working on branch \`${wipBranch}\` (${branchInfo.resumedFromRemote ? "resumed from existing WIP branch" : "created fresh from main"})`
  );

  const comments = await gh.listIssueComments(issue.number);
  // Prefer structured `.ai-wip/handoff.json` inside the branch, falling back to comment checkpoint
  const branchHandoff = branchInfo.handoff;
  const commentCheckpoint = parseSolverCheckpoint(comments);
  const checkpoint = branchHandoff || commentCheckpoint;

  const threadText = comments
    .filter((c) => !String(c.body || "").includes("<!-- pluribus-solver-checkpoint:"))
    .slice(-8)
    .map((c) => `[${c.user?.login || "User"}]:\n${(c.body || "").slice(0, 1800)}`)
    .join("\n\n");

  await gh.ensureLabel("status:ai-in-progress", "c5def5", "Autonomous Gemini solver working on this issue");
  await gh.addLabels(issue.number, ["status:ai-in-progress"]);
  writeActiveIssueMarker(issue.number);

  let targetFiles = (checkpoint?.targetFiles || []).filter(
    (p) => isAllowedEditPath(p) && fs.existsSync(path.join(REPO_ROOT, p))
  );
  let completedFreeAttempts = checkpoint?.completedFreeAttempts || 0;
  let completedPaidAttempts = checkpoint?.completedPaidAttempts || 0;
  let handoffCount = checkpoint?.handoffCount || 0;
  let validationFeedback = checkpoint?.lastValidationFeedback || "";
  let lastModelUsed = checkpoint?.lastModelUsed || "";
  let lastPlanSummary = branchHandoff?.lastPlanSummary || "";
  let partialEditsApplied = [...(branchHandoff?.partialEditsApplied || [])];

  if (checkpoint) {
    console.log(
      `[Solver] Resuming issue #${issue.number} from ${branchHandoff ? WIP_HANDOFF_REL : "issue checkpoint"} (free=${completedFreeAttempts}/${freeMaxAttempts}, paid=${completedPaidAttempts}/${paidMaxAttempts}, handoffs=${handoffCount})`
    );
  }

  // Helper to persist partial edits + `.ai-wip/handoff.json` onto `ai/issue-<N>` when pausing mid-fix
  const saveWipPause = async ({ pauseReason, nextPhase, triggerImmediateContinuation }) => {
    const nextHandoff = triggerImmediateContinuation ? handoffCount + 1 : handoffCount;
    const branchChanged = listWipChangedFiles(REPO_ROOT);
    const mergedPartial = [...new Set([...partialEditsApplied, ...branchChanged])];
    writeWipHandoffFile(REPO_ROOT, {
      issueNumber: issue.number,
      branch: wipBranch,
      targetFiles,
      completedFreeAttempts,
      completedPaidAttempts,
      handoffCount: nextHandoff,
      phase: nextPhase,
      pauseReason,
      lastModelUsed,
      lastPlanSummary,
      lastValidationFeedback: validationFeedback,
      partialEditsApplied: mergedPartial,
      notes:
        pauseReason === "quota_exhausted"
          ? "Paused mid-fix because daily free-tier Gemini quota was reached. Resume from the partial edits and feedback saved in this branch after quota resets."
          : pauseReason === "paid_quota_exhausted"
          ? "Paused cleanly because paid Gemini escalation quota was reached. Partial edits and free-tier attempt history are preserved on this branch until paid quota resets."
          : "Paused cleanly before the workflow time limit. Continue immediately in a fresh runner from the partial edits and feedback saved in this branch.",
    });

    const cpComment =
      pauseReason === "quota_exhausted" || pauseReason === "paid_quota_exhausted"
        ? [
            AGENT_MARKER,
            `⏸️ **${pauseReason === "paid_quota_exhausted" ? "Paid escalation quota reached" : "Free-tier quota reached"} mid-fix — WIP saved on branch \`${wipBranch}\`:**`,
            `- Saved located files, attempt progress (${completedFreeAttempts}/${freeMaxAttempts} free, ${completedPaidAttempts}/${paidMaxAttempts} paid), validation feedback, and ${mergedPartial.length} partial edited file(s) inside \`${WIP_HANDOFF_REL}\` on branch \`${wipBranch}\`.`,
            `- The solver will automatically resume right where it left off once quota resets, and \`${WIP_HANDOFF_REL}\` will be removed automatically before merging into \`main\`.`,
          ].join("\n")
        : formatSolverCheckpointComment(
            {
              targetFiles,
              completedFreeAttempts,
              completedPaidAttempts,
              handoffCount: nextHandoff,
              lastValidationFeedback: validationFeedback,
              lastModelUsed,
              phase: nextPhase,
            },
            AGENT_MARKER
          ) + `\n- **WIP branch:** \`${wipBranch}\` (progress stored in \`${WIP_HANDOFF_REL}\`, auto-removed before merge to \`main\`).`;

    const alreadyPausedSameState =
      branchHandoff &&
      branchHandoff.pauseReason === pauseReason &&
      branchHandoff.completedFreeAttempts === completedFreeAttempts &&
      branchHandoff.completedPaidAttempts === completedPaidAttempts;

    if (!alreadyPausedSameState) {
      await gh.addComment(issue.number, cpComment);
    }
    await gh.removeLabel(issue.number, "status:ai-in-progress");
    await gh.ensureLabel("status:ready-for-ai", "0e8a16", "Ready for autonomous Gemini solver");
    await gh.addLabels(issue.number, ["status:ready-for-ai"]);
    clearActiveIssueMarker();

    return {
      solved: false,
      wipSaved: true,
      wipBranch,
      wipReason: pauseReason,
      handoff: triggerImmediateContinuation,
      issueNumber: issue.number,
      reason: pauseReason === "quota_exhausted" ? "quota_exhausted_wip_saved" : `time_budget_handoff_${nextHandoff}`,
    };
  };

  // Step 1: Locate ONLY the relevant files using ultra-cheap Tier 1 Flash-Lite (skip if checkpoint already located them)
  if (targetFiles.length === 0) {
    const manifestLines = manifest
      .filter((f) => addons.length === 0 || addons.some((a) => f.path.startsWith(`${a}/`)) || f.path.startsWith("PluribusCore/"))
      .map((f) => `${f.path} (${Math.ceil(f.bytes / 1024)}KB)`)
      .join("\n");

    try {
      const locateRes = await generateWithBudget({
        ai,
        budgetState,
        task: "file_locate",
        priority,
        complexity: 1,
        systemInstruction:
          "You are locating files in the Pluribus WoW Addon Suite (Warcraft Forever 1.60.1, Lua 5.1). Return ONLY the 1-8 most relevant file paths needed to solve the issue so we conserve tokens.",
        contents: [
          `Issue #${issue.number}: ${issue.title}`,
          `Body:\n${(issue.body || "").slice(0, 4000)}`,
          threadText ? `Comments:\n${threadText}` : "",
          `Candidate Files:\n${manifestLines}`,
        ].join("\n\n"),
        responseSchema: LOCATE_SCHEMA,
        timeoutMs: 3 * 60_000,
      });

      lastModelUsed = locateRes.model;
      lastPlanSummary = locateRes.parsed?.plan || lastPlanSummary;
      targetFiles = (locateRes.parsed?.files || [])
        .filter((p) => isAllowedEditPath(p) && fs.existsSync(path.join(REPO_ROOT, p)))
        .slice(0, 8);
    } catch (err) {
      if (err?.code === "BUDGET_EXHAUSTED") {
        await gh.removeLabel(issue.number, "status:ai-in-progress");
        clearActiveIssueMarker();
        throw err;
      }
      throw err;
    }

    if (targetFiles.length === 0) {
      targetFiles.push("PluribusCore/Core/Utilities.lua");
    }
  }

  const solveSystem = [
    "You are the autonomous senior Lua 5.1 & Warcraft Forever 1.60.1 (Interface: 16001) addon engineer for the Pluribus Suite.",
    "Rules:",
    "1. Write strict Lua 5.1 compatible code (NO '//' integer division, NO 'goto', NO Lua 5.2+ features).",
    "2. Guard any secure frame mutations with `not (InCombatLockdown and InCombatLockdown())`.",
    "3. Guard optional APIs and table accesses cleanly against nil errors.",
    "4. NEVER hook OnMouseDown/OnMouseUp on WorldMapFrame.ScrollContainer.Child (breaks zone clicking).",
    "5. Provide surgical, exact search-and-replace hunks in `edits` where `search` appears verbatim once in the file.",
    "6. Only edit files inside non-DB Pluribus* addon directories or tools/. Do NOT ask for human confirmation.",
    "7. NEVER edit files inside PluribusDB/ or PluribusNavigation/Data/ExtractedNavMesh.lua — those are generated locally on the maintainer's PC from game files and pushed directly to `main`. If a DB or NavMesh issue needs fixing, edit ONLY the Python generator scripts in tools/ (or the runtime consumer addon).",
    "8. Classify `recommendedChannel` conservatively: 'alpha' for new features/refactors/multi-file changes, 'beta' for standard bug fixes, 'release' ONLY for tiny low-risk surgical hotfixes.",
  ].join("\n");

  let lastCannotSolveReason = "";

  const allowPaidForThisIssue = allowPaidEscalationForIssue(issue, {
    allowPaidOnAutoAudit: String(process.env.ALLOW_PAID_ON_AUTO_AUDIT || "").toLowerCase() === "true",
  });
  let paidKeyUsable = Boolean(paidAi) && !isPaidModelExhausted(budgetState, paidModelId);

  // Step 2 & 3: Free-tier attempts FIRST (must fail `freeMaxAttempts` times before paid Gemini 4 Neon XHIGH!)
  while (true) {
    // If free attempts already failed and paid key is configured but quota-exhausted today, pause cleanly on WIP branch (exit 0)
    if (
      completedFreeAttempts >= freeMaxAttempts &&
      Boolean(paidAi) &&
      allowPaidForThisIssue &&
      isPaidModelExhausted(budgetState, paidModelId)
    ) {
      console.log(
        `[Solver] Paid model ${paidModelId} quota already reached for today; preserving WIP on \`${wipBranch}\` without failing.`
      );
      return saveWipPause({
        pauseReason: "paid_quota_exhausted",
        nextPhase: "paid_neon",
        triggerImmediateContinuation: false,
      });
    }

    const nextStep = decideNextSolvePhase({
      completedFreeAttempts,
      completedPaidAttempts,
      freeMaxAttempts,
      paidMaxAttempts,
      hasPaidKey: paidKeyUsable,
      forcePaidNeon,
      allowPaidEscalation: allowPaidForThisIssue,
    });

    if (nextStep.phase === "exhausted") {
      break;
    }

    // Check remaining soft time budget BEFORE launching another long thinking call
    const timeStatus = getTimeBudgetStatus({
      startedAtMs: RUN_STARTED_AT_MS,
      softBudgetMs,
      minHeadroomMs,
    });

    if (!timeStatus.canStartAttempt) {
      if (handoffCount < maxHandoffs) {
        console.log(
          `[Solver] Time budget checkpoint reached (${timeStatus.elapsedMin}m elapsed, ${timeStatus.remainingMin}m left). Saving WIP branch \`${wipBranch}\` and handing off.`
        );
        return saveWipPause({
          pauseReason: "time_budget",
          nextPhase: nextStep.phase,
          triggerImmediateContinuation: true,
        });
      }
      console.warn(`[Solver] Max handoffs (${maxHandoffs}) reached with insufficient time remaining.`);
      break;
    }

    const isPaidPhase = nextStep.phase === "paid_neon";
    const filesContext = readFilesContext(targetFiles, isPaidPhase ? 220_000 : 110_000);
    const wipDiff = getWipBranchDiffSummary(REPO_ROOT, "origin/main", 10_000);
    const callTimeoutMs = Math.max(
      3 * 60_000,
      Math.min(isPaidPhase ? 18 * 60_000 : 12 * 60_000, timeStatus.remainingMs - 2 * 60_000)
    );

    const escalationContext = isPaidPhase
      ? `ESCALATION NOTE: ${completedFreeAttempts} previous free-tier solving attempt(s) failed on this issue. You are running on ${paidModelId} with MAX reasoning depth (XHIGH). Deeply analyze the root cause, verify exact line-by-line search blocks, and produce a clean, verified fix.`
      : "";

    const resumeContext =
      wipDiff || lastPlanSummary
        ? [
            `WIP BRANCH CONTEXT (\`${wipBranch}\`):`,
            lastPlanSummary ? `Previous progress summary: ${lastPlanSummary}` : "",
            wipDiff
              ? `Partial syntactically-valid edits already present on this WIP branch (continue building on them rather than starting from scratch):\n\`\`\`diff\n${wipDiff}\n\`\`\``
              : "",
          ]
            .filter(Boolean)
            .join("\n")
        : "";

    const solvePrompt = [
      `Issue #${issue.number} [${priority.toUpperCase()}, complexity ${complexity}/5]: ${issue.title}`,
      `Description:\n${(issue.body || "").slice(0, 4500)}`,
      threadText ? `Comments:\n${threadText}` : "",
      escalationContext,
      resumeContext,
      validationFeedback ? `PREVIOUS ATTEMPT FAILED — FIX THESE EXACT ERRORS:\n${validationFeedback}` : "",
      `Relevant Source Files:\n${filesContext}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    let solveRes = null;
    try {
      if (isPaidPhase) {
        if (nextStep.attemptNumber === 1) {
          console.log(
            `[Solver] Escalating issue #${issue.number} to paid ${paidModelId} (XHIGH) after ${completedFreeAttempts} failed free-tier attempt(s).`
          );
        }
        solveRes = await generateWithPaidModel({
          paidAi,
          budgetState,
          model: paidModelId,
          thinkingLevel: "XHIGH",
          systemInstruction: solveSystem,
          contents: solvePrompt,
          responseSchema: PATCH_SCHEMA,
          timeoutMs: callTimeoutMs,
        });
      } else {
        solveRes = await generateWithBudget({
          ai,
          budgetState,
          task: nextStep.attemptNumber >= 2 ? "solve_retry" : "solve",
          priority,
          complexity,
          attempt: nextStep.attemptNumber,
          systemInstruction: solveSystem,
          contents: solvePrompt,
          responseSchema: PATCH_SCHEMA,
          timeoutMs: callTimeoutMs,
        });
      }
    } catch (err) {
      if (err?.code === "CALL_TIMEOUT") {
        validationFeedback = `Model call timed out (${err.message}).`;
        console.warn(`[Solver] ${validationFeedback}`);
        if (isPaidPhase) completedPaidAttempts++;
        else completedFreeAttempts++;
        continue;
      }
      if (err?.code === "BUDGET_EXHAUSTED" && !isPaidPhase) {
        // Free-tier quota hit mid-fix: save all partial edits + `.ai-wip/handoff.json` on `ai/issue-<N>` so next run continues without restarting!
        console.log(
          `[Solver] Daily free quota exhausted mid-fix on #${issue.number}; saving WIP checkpoint on branch \`${wipBranch}\`.`
        );
        return saveWipPause({
          pauseReason: "quota_exhausted",
          nextPhase: nextStep.phase,
          triggerImmediateContinuation: false,
        });
      }
      if (err?.code === "PAID_QUOTA_EXHAUSTED") {
        console.warn(
          `[Solver] Paid quota reached for ${paidModelId}; saving WIP checkpoint on \`${wipBranch}\` and exiting cleanly.`
        );
        return saveWipPause({
          pauseReason: "paid_quota_exhausted",
          nextPhase: "paid_neon",
          triggerImmediateContinuation: false,
        });
      }
      if (err?.code === "PAID_KEY_UNAVAILABLE") {
        console.warn(`[Solver] Paid API key unavailable (${err.message}); continuing cleanly without paid escalation.`);
        paidKeyUsable = false;
        break;
      }
      if (isPaidPhase) {
        validationFeedback = `Paid ${paidModelId} call failed: ${err.message}`;
        console.warn(`[Solver] ${validationFeedback}`);
        completedPaidAttempts++;
        continue;
      }
      throw err;
    }

    lastModelUsed = isPaidPhase
      ? `${solveRes.model} (${solveRes.thinkingLevel} · paid)`
      : `${solveRes.model} (${solveRes.thinkingLevel})`;
    const plan = solveRes.parsed || {};
    if (plan.summary) lastPlanSummary = plan.summary;

    if (plan.cannotSolveReason && plan.cannotSolveReason.trim().length > 0 && (!plan.edits || plan.edits.length === 0)) {
      lastCannotSolveReason = plan.cannotSolveReason.trim();
      if (isPaidPhase) {
        removeWipArtifacts(REPO_ROOT);
        await gh.removeLabel(issue.number, "status:ai-in-progress");
        await gh.removeLabel(issue.number, "status:ready-for-ai");
        await gh.ensureLabel("status:ai-blocked", "5319e7", "Autonomous solver hit a blocker");
        await gh.addLabels(issue.number, ["status:ai-blocked"]);
        clearActiveIssueMarker();
        await gh.addComment(
          issue.number,
          `${AGENT_MARKER}\nI investigated this issue across free-tier attempts and escalated to paid \`${lastModelUsed}\`, but it cannot be resolved safely via automated code edits:\n\n> ${lastCannotSolveReason}\n\n<sub>Analyzed with \`${lastModelUsed}\`</sub>`
        );
        return { solved: false, reason: lastCannotSolveReason };
      }

      completedFreeAttempts++;
      validationFeedback = `Free-tier attempt #${completedFreeAttempts} returned cannotSolveReason: "${lastCannotSolveReason}". Re-examine the source files carefully and attempt a concrete fix.`;
      console.warn(`[Free Attempt ${completedFreeAttempts}/${freeMaxAttempts}] ${validationFeedback}`);
      continue;
    }

    const patchResult = applyEditsAtomically(REPO_ROOT, plan.edits);
    if (!patchResult.ok) {
      validationFeedback = `Patch application failed:\n- ${patchResult.errors.join("\n- ")}`;
      if (isPaidPhase) {
        completedPaidAttempts++;
        console.warn(`[Paid Attempt ${completedPaidAttempts}/${paidMaxAttempts}] ${validationFeedback}`);
      } else {
        completedFreeAttempts++;
        console.warn(`[Free Attempt ${completedFreeAttempts}/${freeMaxAttempts}] ${validationFeedback}`);
      }
      continue;
    }

    const branchChangedNow = [...new Set([...listWipChangedFiles(REPO_ROOT), ...patchResult.changedFiles])];
    const luaCheck = validateWorkspaceFiles(REPO_ROOT, branchChangedNow);
    if (!luaCheck.ok) {
      // Never keep broken Lua 5.1 syntax or broken TOCs on the WIP branch
      patchResult.rollback();
      validationFeedback = `Automated Lua 5.1 / TOC validation failed:\n- ${luaCheck.errors.join("\n- ")}`;
      if (isPaidPhase) {
        completedPaidAttempts++;
        console.warn(`[Paid Attempt ${completedPaidAttempts}/${paidMaxAttempts}] ${validationFeedback}`);
      } else {
        completedFreeAttempts++;
        console.warn(`[Free Attempt ${completedFreeAttempts}/${freeMaxAttempts}] ${validationFeedback}`);
      }
      continue;
    }

    const extraErrors = runExtraToolChecks(branchChangedNow);
    if (extraErrors.length > 0) {
      // Lua 5.1 syntax is valid! Keep partial progress on the isolated WIP branch `ai/issue-<N>`
      // so subsequent retries (or resumed runs after quota/timeout pause) build directly on it!
      partialEditsApplied = [...new Set([...partialEditsApplied, ...patchResult.changedFiles])];
      validationFeedback = `CurseForge / WoW Simulator verification failed (partial valid Lua edits kept on WIP branch \`${wipBranch}\`):\n- ${extraErrors.join("\n- ")}`;
      if (isPaidPhase) {
        completedPaidAttempts++;
        console.warn(`[Paid Attempt ${completedPaidAttempts}/${paidMaxAttempts}] ${validationFeedback}`);
      } else {
        completedFreeAttempts++;
        console.warn(`[Free Attempt ${completedFreeAttempts}/${freeMaxAttempts}] ${validationFeedback}`);
      }
      continue;
    }

    // All checks passed! Remove temporary `.ai-wip/` files BEFORE bumping versions and merging into `main`!
    removeWipArtifacts(REPO_ROOT);

    const currentVersion = readCurrentSuiteVersion(REPO_ROOT);
    const bumpType = chooseBumpTypeFromLabels(issue.labels, {
      recommendedBump: plan.recommendedBump,
      breakingChange: Boolean(plan.breakingChange),
    });
    const channel = chooseReleaseChannel({
      labels: issue.labels,
      complexity,
      changedFiles: branchChangedNow,
      isProactiveAudit: false,
      recommendedChannel: plan.recommendedChannel,
      breakingChange: Boolean(plan.breakingChange),
      currentVersion,
      promoteChannel,
    });
    const versionInfo = bumpAllAddonVersions(REPO_ROOT, { bumpType, channel });

    const postBumpCheck = validateWorkspaceFiles(REPO_ROOT, ["PluribusCore/Core/Constants.lua"]);
    if (!postBumpCheck.ok) {
      patchResult.rollback();
      throw new Error(`Post-version-bump validation failed: ${postBumpCheck.errors.join("; ")}`);
    }

    budgetState.solvedIssuesToday = (budgetState.solvedIssuesToday || 0) + 1;
    clearActiveIssueMarker();

    return {
      solved: true,
      issueNumber: issue.number,
      wipBranch,
      summary: plan.summary || `Resolved issue #${issue.number}`,
      changelogEntry: plan.changelogEntry || `Fixed #${issue.number}: ${issue.title}`,
      changedFiles: [...new Set([...branchChangedNow, ...versionInfo.updatedFiles])],
      version: versionInfo,
      modelUsed: lastModelUsed,
      escalatedToPaid: isPaidPhase,
    };
  }

  // All free attempts (+ paid Neon retries if configured) exhausted -> mark blocked transparently
  removeWipArtifacts(REPO_ROOT);
  await gh.removeLabel(issue.number, "status:ai-in-progress");
  await gh.removeLabel(issue.number, "status:ready-for-ai");
  await gh.ensureLabel("status:ai-blocked", "5319e7", "Autonomous solver hit a blocker");
  await gh.addLabels(issue.number, ["status:ai-blocked"]);
  clearActiveIssueMarker();

  const paidNote = paidAi
    ? `Escalated to paid \`${paidModelId}\` (XHIGH) for ${completedPaidAttempts} additional retry attempt(s), which also failed validation.`
    : `No \`GEMINI_PAID_API_KEY\` secret configured — add it in GitHub Actions Secrets to automatically retry failed issues with \`${paidModelId}\` on max thinking (\`XHIGH\`).`;

  await gh.addComment(
    issue.number,
    [
      AGENT_MARKER,
      `I attempted ${completedFreeAttempts} free-tier fix(es)${completedPaidAttempts ? ` and ${completedPaidAttempts} paid \`${paidModelId}\` (XHIGH) escalation retry(s)` : ""}, but automated Lua 5.1 / WoW Simulator / CurseForge verification did not pass:`,
      "",
      "```",
      (validationFeedback || lastCannotSolveReason || "Unknown validation failure").slice(0, 1500),
      "```",
      "",
      paidNote,
      "",
      `<sub>Last model tried: \`${lastModelUsed || "unknown"}\`</sub>`,
    ].join("\n")
  );
  return { solved: false, reason: "validation_failed" };
}

/**
 * Proactive End-of-Day Free-Tier Utilization Sweep:
 * Runs conservatively near Pacific Time midnight when >=30% daily tokens remain unused.
 * Strictly uses FREE-TIER models only — NEVER uses the paid escalation token.
 */
async function runProactiveAudit({ ai, budgetState, manifest }) {
  const luaFiles = manifest.filter((f) => f.path.endsWith(".lua") && f.bytes >= 4000 && f.bytes <= 65000);
  if (!luaFiles.length) return { solved: false, reason: "no_candidates" };

  const idx =
    (Math.abs(
      budgetState.pacificDay.split("").reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) | 0, 7)
    ) +
      (budgetState.proactiveRunsToday || 0)) %
    luaFiles.length;
  const chosen = luaFiles[idx];
  const fileCtx = readFilesContext([chosen.path], 70_000);

  const res = await generateWithBudget({
    ai,
    budgetState,
    task: "proactive_scan",
    priority: "low",
    complexity: 2,
    systemInstruction: [
      "You are performing a conservative, high-signal Lua 5.1 nil-safety & Warcraft Forever 1.60.1 combat-lockdown audit.",
      "ONLY emit edits if you find a genuine, concrete bug (unguarded nil dereference, missing InCombatLockdown() around protected frame calls, or Lua 5.1 syntax bug).",
      "If the file is already solid, set cannotSolveReason='No defects found' and edits=[]. NEVER do cosmetic churn!",
    ].join("\n"),
    contents: `Audit this file for concrete nil-safety or combat-lockdown defects:\n\n${fileCtx}`,
    responseSchema: PATCH_SCHEMA,
    timeoutMs: 6 * 60_000,
  });

  budgetState.proactiveRunsToday = (budgetState.proactiveRunsToday || 0) + 1;
  const plan = res.parsed || {};
  if (!plan.edits || plan.edits.length === 0) {
    return { solved: false, reason: `Proactive audit clean on ${chosen.path}` };
  }

  const patchResult = applyEditsAtomically(REPO_ROOT, plan.edits);
  if (!patchResult.ok) {
    return { solved: false, reason: `Proactive patch skipped: ${patchResult.errors.join("; ")}` };
  }

  const check = validateWorkspaceFiles(REPO_ROOT, patchResult.changedFiles);
  const extraErrors = runExtraToolChecks(patchResult.changedFiles);
  if (!check.ok || extraErrors.length > 0) {
    patchResult.rollback();
    return { solved: false, reason: `Proactive patch failed validation: ${[...check.errors, ...extraErrors].join("; ")}` };
  }

  const versionInfo = bumpAllAddonVersions(REPO_ROOT, { bumpType: "patch", channel: "alpha" });
  return {
    solved: true,
    issueNumber: null,
    wipBranch: "",
    summary: `Proactive Lua nil-safety & stability hardening in ${chosen.path}: ${plan.summary}`,
    changelogEntry: plan.changelogEntry || `Hardened nil-safety in ${chosen.path}`,
    changedFiles: [...patchResult.changedFiles, ...versionInfo.updatedFiles],
    version: versionInfo,
    modelUsed: `${res.model} (${res.thinkingLevel})`,
  };
}

/**
 * 1-click channel promotion (e.g. graduate 2.3.0-alpha.2 -> 2.3.0-beta.1 or 2.3.0-beta.2 -> 2.3.0)
 * Uses ZERO Gemini tokens and immediately syncs all 11 TOCs + Constants.lua (enabling/disabling version broadcast).
 */
function runManualChannelPromotion(promoteChannel) {
  const versionInfo = bumpAllAddonVersions(REPO_ROOT, {
    bumpType: "patch",
    channel: promoteChannel,
  });
  const check = validateWorkspaceFiles(REPO_ROOT, ["PluribusCore/Core/Constants.lua"]);
  if (!check.ok) {
    throw new Error(`Promotion validation failed: ${check.errors.join("; ")}`);
  }
  return {
    solved: true,
    issueNumber: null,
    wipBranch: "",
    summary: `Promote Pluribus Suite from ${versionInfo.previous} to ${versionInfo.next} (${versionInfo.channel})`,
    changelogEntry: `Promoted build to ${versionInfo.channel.toUpperCase()} (${versionInfo.tag})`,
    changedFiles: versionInfo.updatedFiles,
    version: versionInfo,
    modelUsed: "manual-promotion (0 tokens)",
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--recover-stale")) {
    const gh = createGitHubClient();
    const activeFromFile = readActiveIssueMarker();
    const explicitIssue = activeFromFile || Number(process.env.ISSUE_NUMBER || 0);
    const reclaimed = await recoverStaleLocks(gh, {
      explicitIssueNumber: explicitIssue,
      staleThresholdMin: Number(process.env.SOLVER_STALE_LOCK_MIN || DEFAULT_STALE_LOCK_MIN),
    });
    clearActiveIssueMarker();
    console.log(`[Recovery] Stale lock cleanup complete (reclaimed=${reclaimed}).`);
    return;
  }

  const budgetFile = process.env.BUDGET_STATE_FILE || path.resolve(".ai-state/budget.json");
  const requestedIssue = Number(process.env.ISSUE_NUMBER || 0);
  const promoteChannelRaw = String(process.env.PROMOTE_CHANNEL || "").trim().toLowerCase();
  const promoteChannel = VALID_CHANNELS.includes(promoteChannelRaw) ? promoteChannelRaw : "";
  const forcePaidNeon = String(process.env.FORCE_PAID_NEON || "").toLowerCase() === "true";

  const catalog = getModelCatalog(process.env);
  const budgetState = loadBudgetState(budgetFile, new Date(), catalog);

  setOutput("solved", "false");
  setOutput("handoff", "false");
  setOutput("wip_saved", "false");
  setOutput("wip_branch", "");

  let activeGh = null;
  let activeIssueNumber = 0;

  try {
    let outcome = null;

    // Fast path: manual channel promotion (no issue selected, promote_channel chosen)
    if (promoteChannel && requestedIssue === 0) {
      console.log(`[Solver] Manual channel promotion requested -> ${promoteChannel}`);
      outcome = runManualChannelPromotion(promoteChannel);
    } else {
      const gh = createGitHubClient();
      activeGh = gh;
      const ai = createGeminiClient();
      const paidAi = createPaidGeminiClient();
      if (paidAi) {
        console.log(`[Solver] Paid escalation token detected (${process.env.GEMINI_PAID_MODEL || "gemini-4-neon"} @ XHIGH after failed free-tier attempts).`);
      }

      // Always reclaim any stale `status:ai-in-progress` locks from prior crashed/timed-out runs
      await recoverStaleLocks(gh, {
        staleThresholdMin: Number(process.env.SOLVER_STALE_LOCK_MIN || DEFAULT_STALE_LOCK_MIN),
      });

      const manifest = listRepoAddonFiles();
      let targetIssue = null;

      if (requestedIssue > 0) {
        const iss = await gh.getIssue(requestedIssue);
        if (iss && iss.state === "open" && !iss.pull_request) {
          const names = new Set((iss.labels || []).map((l) => l.name.toLowerCase()));
          if (!names.has("status:needs-info") && !names.has("status:ai-in-progress")) {
            if (names.has("status:ai-blocked")) {
              await gh.removeLabel(iss.number, "status:ai-blocked");
            }
            targetIssue = iss;
          }
        }
      } else {
        const openIssues = await gh.listOpenIssues();
        const ranked = rankIssuesForWork(openIssues);
        targetIssue = ranked[0] || null;
      }

      if (targetIssue) {
        activeIssueNumber = targetIssue.number;
        console.log(`[Solver] Selected Issue #${targetIssue.number}: ${targetIssue.title}`);
        outcome = await solveIssue({
          ai,
          paidAi,
          gh,
          budgetState,
          issue: targetIssue,
          manifest,
          promoteChannel,
          forcePaidNeon,
        });
      } else {
        const sweep = shouldRunEndOfDaySweep(budgetState, new Date(), catalog);
        console.log(`[Solver] No ready issues. End-of-day sweep: ${sweep.run} (${sweep.reason})`);
        if (sweep.run) {
          outcome = await runProactiveAudit({ ai, budgetState, manifest });
        }
      }

      if (outcome && outcome.wipSaved && outcome.wipBranch) {
        setOutput("wip_saved", "true");
        setOutput("wip_branch", outcome.wipBranch);
        setOutput("wip_issue_number", outcome.issueNumber || "");
        setOutput("wip_reason", outcome.wipReason || "checkpoint");
        if (outcome.handoff && outcome.issueNumber) {
          setOutput("handoff", "true");
          setOutput("handoff_issue_number", outcome.issueNumber);
        }
        appendSummary(
          `### Autonomous Solver: Saved WIP Progress on Branch \`${outcome.wipBranch}\`\n- Issue **#${outcome.issueNumber}** paused cleanly (\`${outcome.wipReason}\`) with partial edits and \`${WIP_HANDOFF_REL}\` saved on \`${outcome.wipBranch}\`.\n- ${outcome.handoff ? "Automatically handing off to a fresh runner now." : "Will automatically resume right where it left off after quota resets."}\n\n${formatBudgetMarkdown(budgetState, new Date(), catalog)}`
        );
        return;
      }

      if (outcome && outcome.solved && outcome.issueNumber) {
        await gh.removeLabel(outcome.issueNumber, "status:ai-in-progress");
        await gh.removeLabel(outcome.issueNumber, "status:ready-for-ai");
        const touchedPythonTools = outcome.changedFiles.some((f) => f.startsWith("tools/") && f.endsWith(".py"));
        if (touchedPythonTools) {
          await gh.ensureLabel(
            "needs-local-db-rebuild",
            "fbca04",
            "Python DB/NavMesh generator updated — run local PC extraction and push to main"
          );
          await gh.addLabels(outcome.issueNumber, ["needs-local-db-rebuild"]);
        }
        const ch = outcome.version.channel;
        const deployNote =
          ch === "release"
            ? "Stable **`release`** packaged — **awaiting maintainer approval** in GitHub Actions before CurseForge & GitHub Release deployment."
            : `Auto-deploying as CurseForge **\`${ch}\`** pre-release (in-game version broadcasting disabled in \`${ch}\` builds).`;
        const rebuildNote = touchedPythonTools
          ? "\n> **Local DB/NavMesh Rebuild Needed:** A Python generator in `tools/` was updated. When ready on your PC, pull `main`, re-run the extraction script, and run `python tools/push_local_db.py` (or push `PluribusDB/` & `ExtractedNavMesh.lua` to `main`) to auto-publish the rebuilt DB/NavMesh."
          : "";
        await gh.addComment(
          outcome.issueNumber,
          [
            AGENT_MARKER,
            `Resolved automatically on branch \`${outcome.wipBranch || "main"}\`, merged cleanly to \`main\` (with temporary WIP notes removed), and tagged as **\`${outcome.version.tag}\`** (\`${ch}\`).`,
            deployNote + rebuildNote,
            "",
            `**Summary:** ${outcome.summary}`,
            `**Modified files:** ${outcome.changedFiles
              .filter((f) => !f.endsWith(".toc") && !f.endsWith("Constants.lua"))
              .map((f) => `\`${f}\``)
              .join(", ")}`,
            "",
            `<sub>Solved autonomously with \`${outcome.modelUsed}\` · Passed Lua 5.1, CurseForge Compliance & WoW 1.60.1 Simulator validation</sub>`,
          ].join("\n")
        );
        await gh.closeIssue(outcome.issueNumber, "completed");
      }
    }

    if (outcome && outcome.solved) {
      setOutput("solved", "true");
      setOutput("wip_branch", outcome.wipBranch || "");
      setOutput("tag", outcome.version.tag);
      setOutput("version", outcome.version.next);
      setOutput("channel", outcome.version.channel);
      setOutput("is_release", outcome.version.isRelease ? "true" : "false");
      setOutput("issue_number", outcome.issueNumber || "");
      setOutput(
        "commit_message",
        outcome.issueNumber
          ? `Fix #${outcome.issueNumber} (${outcome.version.channel}): ${outcome.summary.slice(0, 64)} [ai-solved]`
          : `Release ${outcome.version.tag} (${outcome.version.channel}): ${outcome.summary.slice(0, 64)}`
      );
      setOutput("changelog_entry", outcome.changelogEntry);

      appendSummary(
        `### Autonomous Solver: Tagged \`${outcome.version.tag}\` (\`${outcome.version.channel}\`)\n- ${outcome.summary}\n- In-game version broadcast: **${outcome.version.isRelease ? "ENABLED (release)" : "DISABLED (pre-release)"}**\n- Deployment: **${outcome.version.isRelease ? "Requires your approval in GitHub Actions (`curseforge-release` environment)" : "Automatic CurseForge + GitHub Pre-release"}**\n- Model: \`${outcome.modelUsed}\`\n\n${formatBudgetMarkdown(budgetState, new Date(), catalog)}`
      );
    } else {
      appendSummary(
        `### Autonomous Solver: Idle / No Release\n- Reason: ${outcome?.reason || "No ready issues in queue"}\n\n${formatBudgetMarkdown(budgetState, new Date(), catalog)}`
      );
    }
  } catch (err) {
    if (activeGh && activeIssueNumber > 0) {
      await activeGh.removeLabel(activeIssueNumber, "status:ai-in-progress").catch(() => {});
      clearActiveIssueMarker();
    }
    if (err.code === "BUDGET_EXHAUSTED") {
      console.log("[Solver] All free-tier models exhausted for current PT day; will resume cleanly after PT midnight.");
      appendSummary(
        `### Autonomous Solver: Paused (Daily Free Quota Exhausted)\n${formatBudgetMarkdown(budgetState, new Date(), catalog)}`
      );
      return;
    }
    throw err;
  } finally {
    budgetState.runsToday = (budgetState.runsToday || 0) + 1;
    saveBudgetState(budgetFile, budgetState, new Date());
  }
}

main().catch((err) => {
  console.error("[Solver Fatal]", err);
  process.exit(1);
});
