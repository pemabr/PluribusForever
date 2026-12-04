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
  createDecisionsClient,
  createGeminiClient,
  createPaidGeminiClient,
  evaluateWithDecisionModel,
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
  DEFAULT_PAID_PLAN_MODE,
  DEFAULT_PAID_THINKING_LEVEL,
  DEFAULT_SOFT_TIMEOUT_MIN,
  DEFAULT_STALE_LOCK_MIN,
  allowPaidEscalationForIssue,
  decideNextSolvePhase,
  findStaleInProgressIssues,
  formatSolverCheckpointComment,
  getTimeBudgetStatus,
  isTransientUnavailableError,
  parseSolverCheckpoint,
} from "./checkpoint.mjs";
import {
  DEFAULT_DECISION_MODEL,
  buildPlanDecisionRequest,
  interpretPlanDecisions,
  normalizeDecisionModelId,
} from "./decisions.mjs";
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
  buildOrUpdateCodeIndex,
  buildTargetedFilesContext,
  formatMemoryIndexMarkdown,
  formatNumberedLines,
  loadCodeIndex,
  loadMemoryState,
  queryCodeIndex,
  recordMemorySavings,
  recordSolvedIssueMemory,
  retrieveRelevantMemory,
  saveCodeIndex,
  saveMemoryState,
} from "./memory-index.mjs";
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

const PLAN_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    rootCause: {
      type: Type.STRING,
      description: "Concrete technical root cause of the issue in Warcraft Forever 1.60.1 / Lua 5.1.",
    },
    targetFiles: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: "Up to 8 repository-relative file paths inside non-DB Pluribus* addon directories or tools/ needed for the fix.",
    },
    approachOptions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING, description: "Short snake_case identifier such as 'secure_macro_buttons' or 'combat_guard_fallback'" },
          summary: { type: Type.STRING, description: "Concise description of this implementation approach." },
          tradeoffs: { type: Type.STRING, description: "Key trade-offs, compatibility notes, or edge cases." },
          riskLevel: { type: Type.STRING, description: "'low', 'medium', or 'high'" },
        },
        required: ["id", "summary", "tradeoffs", "riskLevel"],
      },
      description: "2-3 concrete candidate implementation approaches for the decision model to choose between.",
    },
    clarifyingQuestions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING, description: "Short snake_case question ID" },
          question: { type: Type.STRING, description: "Specific architectural or behavioral design choice to decide." },
          options: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                id: { type: Type.STRING, description: "Short snake_case option ID" },
                label: { type: Type.STRING, description: "Short option label" },
                description: { type: Type.STRING, description: "What this option means in Lua/WoW behavior" },
              },
              required: ["id", "label", "description"],
            },
          },
        },
        required: ["id", "question", "options"],
      },
      description: "0-3 structured clarifying design questions with 2-4 concrete options each for the decision model to resolve.",
    },
    steps: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: "Ordered, surgical edit steps to apply once the decision model approves the plan.",
    },
    recommendedChannel: {
      type: Type.STRING,
      description: "Recommended release channel: 'alpha', 'beta', or 'release'.",
    },
    recommendedBump: {
      type: Type.STRING,
      description: "Recommended SemVer bump: 'patch', 'minor', or 'major'.",
    },
    cannotSolveReason: {
      type: Type.STRING,
      description: "Empty string if solvable. Non-empty ONLY if this issue truly cannot be solved via automated code edits.",
    },
  },
  required: ["rootCause", "targetFiles", "approachOptions", "clarifyingQuestions", "steps", "recommendedChannel", "recommendedBump", "cannotSolveReason"],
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
          mode: {
            type: Type.STRING,
            description:
              "PREFERRED: 'replace_lines' (uses 1-based startLine..endLine from the numbered source + 'replace', zero search mismatch!). Alternatives: 'replace' (small exact search/replace), 'append', or 'create' (brand-new file).",
          },
          startLine: {
            type: Type.INTEGER,
            description: "1-based inclusive starting line number from the 'N| ' source display (REQUIRED for mode='replace_lines').",
          },
          endLine: {
            type: Type.INTEGER,
            description: "1-based inclusive ending line number from the 'N| ' source display (REQUIRED for mode='replace_lines').",
          },
          search: {
            type: Type.STRING,
            description:
              "Leave empty ('') for mode='replace_lines'. For mode='replace' ONLY: short non-empty verbatim anchor copied from the file (WITHOUT 'N| ' prefixes).",
          },
          replace: {
            type: Type.STRING,
            description:
              "Replacement Lua/Python code (WITHOUT 'N| ' line-number prefixes) for mode='replace_lines' or mode='replace'.",
          },
          content: { type: Type.STRING, description: "Full file content (ONLY when mode='create' for a brand-new file)" },
        },
        required: ["path", "mode"],
      },
    },
  },
  required: ["summary", "changelogEntry", "recommendedChannel", "recommendedBump", "breakingChange", "cannotSolveReason", "edits"],
};

const REVIEW_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    approved: {
      type: Type.BOOLEAN,
      description:
        "True ONLY if the drafted fix completely solves the issue with zero Lua 5.1 syntax issues, nil-dereference risks, taint/combat-lockdown bugs, or unintended regressions.",
    },
    reviewNotes: {
      type: Type.STRING,
      description: "Concise technical review verdict or summary of corrections applied.",
    },
    recommendedChannel: {
      type: Type.STRING,
      description: "Calibrated release channel: 'alpha', 'beta', or 'release'.",
    },
    edits: {
      type: Type.ARRAY,
      items: PATCH_SCHEMA.properties.edits.items,
      description:
        "Empty array if approved=true. If approved=false, provide surgical search/replace edits against the CURRENT files (which already include the fast draft) to correct all defects.",
    },
  },
  required: ["approved", "reviewNotes", "recommendedChannel", "edits"],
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

function readFilesContext(filePaths, maxTotalChars = 150_000) {
  const blocks = [];
  let used = 0;
  for (const rel of filePaths) {
    if (!isAllowedEditPath(rel)) continue;
    const abs = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    const raw = fs.readFileSync(abs, "utf8");
    const totalLines = raw.split(/\r?\n/).length;
    const budget = Math.max(12_000, maxTotalChars - used);
    const truncated = raw.length > budget;
    const slice = truncated ? raw.slice(0, budget) : raw;
    const numbered =
      formatNumberedLines(slice, 1) +
      (truncated ? "\n-- [TRUNCATED FOR TOKEN BUDGET — remaining lines exist intact on disk] --" : "");
    const label = truncated
      ? `PARTIAL — truncated at ${budget}/${raw.length} chars; line numbers 'N| ' are reference-only`
      : `FULL — ${totalLines} lines; line numbers 'N| ' are reference-only for mode='replace_lines'`;
    blocks.push(`=== FILE: ${rel} (${label}) ===\n${numbered}\n=== END FILE: ${rel} ===`);
    used += slice.length;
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
  paidDecisionsAi = null,
  gh,
  budgetState,
  codeIndex = null,
  memoryState = null,
  runSavings = { tokensSaved: 0, skippedFileLocate: false },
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
  const paidThinkingLevel = String(process.env.GEMINI_PAID_THINKING_LEVEL || DEFAULT_PAID_THINKING_LEVEL).trim().toUpperCase();
  const paidPlanMode = String(process.env.GEMINI_PAID_PLAN_MODE ?? String(DEFAULT_PAID_PLAN_MODE)).toLowerCase() !== "false";
  const decisionModelId = normalizeDecisionModelId(process.env.GEMINI_DECISION_MODEL || DEFAULT_DECISION_MODEL);
  const freeDraftReview = String(process.env.GEMINI_FREE_DRAFT_REVIEW ?? "true").toLowerCase() !== "false";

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
          : pauseReason === "api_unavailable"
          ? "Paused cleanly because the Gemini API experienced a temporary 503 high-demand spike. Partial edits and attempt state are preserved on this branch for automatic retry."
          : "Paused cleanly before the workflow time limit. Continue immediately in a fresh runner from the partial edits and feedback saved in this branch.",
    });

    const cpComment =
      pauseReason === "quota_exhausted" || pauseReason === "paid_quota_exhausted" || pauseReason === "api_unavailable"
        ? [
            AGENT_MARKER,
            `⏸️ **${
              pauseReason === "paid_quota_exhausted"
                ? "Paid escalation quota reached"
                : pauseReason === "api_unavailable"
                ? "Gemini API temporarily overloaded (503 high demand)"
                : "Free-tier quota reached"
            } mid-fix — WIP saved on branch \`${wipBranch}\`:**`,
            `- Saved located files, attempt progress (${completedFreeAttempts}/${freeMaxAttempts} free, ${completedPaidAttempts}/${paidMaxAttempts} paid), validation feedback, and ${mergedPartial.length} partial edited file(s) inside \`${WIP_HANDOFF_REL}\` on branch \`${wipBranch}\`.`,
            `- The solver will automatically resume right where it left off on the next run, and \`${WIP_HANDOFF_REL}\` will be removed automatically before merging into \`main\`.`,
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
      reason:
        pauseReason === "quota_exhausted"
          ? "quota_exhausted_wip_saved"
          : pauseReason === "paid_quota_exhausted"
          ? "paid_quota_exhausted_wip_saved"
          : pauseReason === "api_unavailable"
          ? "api_unavailable_wip_saved"
          : `time_budget_handoff_${nextHandoff}`,
    };
  };

  // Deterministic zero-token symbol & stack-trace search over the incremental SHA-256 code index
  const indexQuery = codeIndex
    ? queryCodeIndex(codeIndex, {
        title: issue.title,
        body: issue.body,
        threadText,
        addons,
        maxFiles: 6,
      })
    : { topFiles: [], confidence: "low", canSkipFileLocate: false, compactIndexSummary: "" };

  // Step 1: Locate ONLY the relevant files — skip `file_locate` API call completely when the zero-token symbol index has high confidence!
  if (targetFiles.length === 0) {
    if (indexQuery.canSkipFileLocate) {
      targetFiles = indexQuery.topFiles
        .map((f) => f.path)
        .filter((p) => isAllowedEditPath(p) && fs.existsSync(path.join(REPO_ROOT, p)))
        .slice(0, 6);
      if (targetFiles.length > 0) {
        runSavings.skippedFileLocate = true;
        runSavings.tokensSaved += 3000;
        recordMemorySavings(memoryState, { skippedFileLocate: true, tokensSaved: 3000 });
        console.log(
          `[Index] Located ${targetFiles.length} target file(s) via zero-token symbol index (skipped file_locate API call, ~3000 tok saved): ${targetFiles.join(", ")}`
        );
      }
    }

    if (targetFiles.length === 0) {
      const candidateDirectory =
        indexQuery.compactIndexSummary ||
        manifest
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
            `Indexed Candidate Files & Symbols:\n${candidateDirectory}`,
          ]
            .filter(Boolean)
            .join("\n\n"),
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
        if (isTransientUnavailableError(err)) {
          const indexedFallback = indexQuery.topFiles
            .map((f) => f.path)
            .filter((p) => isAllowedEditPath(p) && fs.existsSync(path.join(REPO_ROOT, p)))
            .slice(0, 6);
          if (indexedFallback.length > 0) {
            console.warn(
              `[Solver] file_locate hit transient 503 (${err.message}); falling back to ${indexedFallback.length} zero-token indexed file(s).`
            );
            targetFiles = indexedFallback;
          } else {
            console.warn(`[Solver] file_locate hit transient 503 (${err.message}); saving WIP checkpoint cleanly.`);
            return saveWipPause({
              pauseReason: "api_unavailable",
              nextPhase: "free",
              triggerImmediateContinuation: false,
            });
          }
        } else if (err?.code === "INVALID_MODEL_JSON" || err instanceof SyntaxError) {
          console.warn(`[Solver] file_locate returned malformed JSON (${err.message}); falling back to indexed/default target file.`);
          targetFiles = indexQuery.topFiles
            .map((f) => f.path)
            .filter((p) => isAllowedEditPath(p) && fs.existsSync(path.join(REPO_ROOT, p)))
            .slice(0, 6);
        } else {
          throw err;
        }
      }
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
    "5. PREFER `mode: \"replace_lines\"` with `startLine` and `endLine` (1-based inclusive line numbers read directly from the `N| ` prefixes in the source below) and `replace` containing ONLY the new code (NEVER include `N| ` prefixes, and leave `search: \"\"`). Multiple `replace_lines` edits on the same file are applied bottom-up automatically using the ORIGINAL line numbers shown. Omit files you are not changing, and keep JSON compact — NEVER dump entire unchanged files.",
    "6. Only edit files inside non-DB Pluribus* addon directories or tools/. Do NOT ask for human confirmation. If the root cause lives solely outside allowed paths (e.g. `.github/` or `scripts/gemini-agent/`), immediately set `cannotSolveReason` and `edits: []` instead of guessing.",
    "7. NEVER edit files inside PluribusDB/ or PluribusNavigation/Data/ExtractedNavMesh.lua — those are generated locally on the maintainer's PC from game files and pushed directly to `main`. If a DB or NavMesh issue needs fixing, edit ONLY the Python generator scripts in tools/ (or the runtime consumer addon).",
    "8. Classify `recommendedChannel` conservatively: 'alpha' for new features/refactors/multi-file changes, 'beta' for standard bug fixes, 'release' ONLY for tiny low-risk surgical hotfixes.",
  ].join("\n");

  let lastCannotSolveReason = "";
  let lastDecisionChannel = "";
  let cachedPaidPlan = null;
  let cachedPaidDecisionDirective = "";
  let lastFailureWasPatchOnly = false;

  const allowPaidForThisIssue = allowPaidEscalationForIssue(issue, {
    allowPaidOnAutoAudit: String(process.env.ALLOW_PAID_ON_AUTO_AUDIT || "").toLowerCase() === "true",
  });
  const isPaidQuotaReached = () => isPaidModelExhausted(budgetState, paidModelId);
  let paidKeyUsable = Boolean(paidAi) && !isPaidQuotaReached();

  // Step 2 & 3: Free-tier attempts FIRST (must fail `freeMaxAttempts` times before paid Gemini 4 Neon Plan Mode!)
  while (true) {
    // If free attempts already failed and paid key is configured but quota-exhausted today, pause cleanly on WIP branch (exit 0)
    if (
      completedFreeAttempts >= freeMaxAttempts &&
      Boolean(paidAi) &&
      allowPaidForThisIssue &&
      isPaidQuotaReached()
    ) {
      console.log(
        `[Solver] Paid model quota (${paidModelId}) already reached for today; preserving WIP on \`${wipBranch}\` without failing.`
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
    const queryForContext = `${issue.title}\n${(issue.body || "").slice(0, 3000)}\n${validationFeedback.slice(0, 1500)}`;
    // Any file that failed patch application or validation on a prior attempt MUST be shown verbatim in FULL
    const feedbackForcedFiles = [
      ...new Set(
        (validationFeedback.match(/(?:Pluribus[A-Za-z0-9_]*|tools)\/[A-Za-z0-9_./-]+\.(?:lua|py|toc)/g) || []).filter(
          (p) => isAllowedEditPath(p) && fs.existsSync(path.join(REPO_ROOT, p))
        )
      ),
    ];
    for (const forced of feedbackForcedFiles) {
      if (!targetFiles.includes(forced)) {
        targetFiles = [forced, ...targetFiles].slice(0, 8);
      }
    }
    const targetedCtx = codeIndex
      ? buildTargetedFilesContext(REPO_ROOT, targetFiles, {
          index: codeIndex,
          queryText: queryForContext,
          maxTotalChars: isPaidPhase ? 280_000 : nextStep.attemptNumber === 1 ? 125_000 : 200_000,
          fullFileThreshold: isPaidPhase || nextStep.attemptNumber > 1 ? 100_000 : 45_000,
          forceFullFiles: isPaidPhase
            ? [...new Set([...feedbackForcedFiles, ...targetFiles.slice(0, 6)])]
            : feedbackForcedFiles,
        })
      : { text: readFilesContext(targetFiles, isPaidPhase ? 280_000 : 180_000), estimatedTokensSaved: 0, slicedFilesCount: 0 };
    const filesContext = targetedCtx.text;
    if (targetedCtx.estimatedTokensSaved > 0) {
      runSavings.tokensSaved += targetedCtx.estimatedTokensSaved;
      recordMemorySavings(memoryState, { tokensSaved: targetedCtx.estimatedTokensSaved });
      console.log(
        `[Index] Sliced ${targetedCtx.slicedFilesCount} large file(s) to relevant symbols (~${targetedCtx.estimatedTokensSaved} input tokens saved this attempt).`
      );
    }
    const memoryCtx = memoryState
      ? retrieveRelevantMemory(memoryState, {
          addons,
          files: targetFiles,
          queryText: `${issue.title}\n${(issue.body || "").slice(0, 2000)}`,
          maxLessons: 6,
          maxChars: 2000,
        })
      : { lessons: [], markdown: "" };
    const wipDiff = getWipBranchDiffSummary(REPO_ROOT, "origin/main", 10_000);
    const callTimeoutMs = Math.max(
      3 * 60_000,
      Math.min(isPaidPhase ? 18 * 60_000 : 12 * 60_000, timeStatus.remainingMs - 2 * 60_000)
    );

    const escalationContext = isPaidPhase
      ? paidPlanMode && paidDecisionsAi
        ? `ESCALATION NOTE: ${completedFreeAttempts} previous free-tier solving attempt(s) failed on this issue. You are running on ${paidModelId} in Plan Mode (${paidThinkingLevel}) paired with the ${decisionModelId} decision model. Analyze the root cause thoroughly, respect the approved architectural decisions, verify exact verbatim search blocks, and produce a clean, verified fix.`
        : `ESCALATION NOTE: ${completedFreeAttempts} previous free-tier solving attempt(s) failed on this issue. You are running on ${paidModelId} (${paidThinkingLevel}). Deeply analyze the root cause, verify exact line-by-line search blocks, and produce a clean, verified fix.`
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
      memoryCtx.markdown || "",
      escalationContext,
      resumeContext,
      validationFeedback ? `PREVIOUS ATTEMPT FAILED — FIX THESE EXACT ERRORS:\n${validationFeedback}` : "",
      `Relevant Source Files:\n${filesContext}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    let solveRes = null;
    let usedPaidPlanMode = false;
    try {
      if (isPaidPhase) {
        if (paidPlanMode && paidDecisionsAi) {
          usedPaidPlanMode = true;
          if (nextStep.attemptNumber === 1) {
            console.log(
              `[Solver] Escalating issue #${issue.number} to paid ${paidModelId} Plan Mode (${paidThinkingLevel}) + ${decisionModelId} after ${completedFreeAttempts} failed free-tier attempt(s).`
            );
          }

          let planProposal = null;
          let decisionDirective = "";
          let activeFilesContext = filesContext;
          const planTimeoutMs = Math.max(2 * 60_000, Math.floor(callTimeoutMs * 0.45));

          if (cachedPaidPlan && lastFailureWasPatchOnly) {
            // Reuse already-approved Stage A+B blueprint when retrying solely after a patch format/range error!
            planProposal = cachedPaidPlan;
            decisionDirective = cachedPaidDecisionDirective;
            console.log(
              `[Solver] Reusing approved Plan Mode blueprint + ${decisionModelId} decision for Stage C retry (skipping redundant Stage A/B calls).`
            );
          } else {
            // Stage A: Generate a structured implementation plan with candidate approaches & clarifying questions (no code patches yet)
            const planSystem = [
              "You are operating in PLAN MODE as the senior Lua 5.1 & Warcraft Forever 1.60.1 (Interface: 16001) architect for the Pluribus Suite.",
              "Do NOT output raw file patches yet. Instead, produce a rigorous implementation plan for an autonomous decision model (`gemini-decision-1`) to review and decide:",
              "1. Identify the exact technical root cause in the provided source files.",
              "2. Propose 2-3 concrete candidate `approachOptions` with clear trade-offs and WoW taint/combat risk levels.",
              "3. Raise 0-3 high-impact `clarifyingQuestions` (each with 2-4 concrete options) when there is a meaningful behavioral or compatibility choice.",
              "4. Outline ordered, surgical `steps` strictly adhering to Lua 5.1 (no '//' or 'goto'), combat-lockdown guards, and never editing PluribusDB/ or ExtractedNavMesh.lua.",
            ].join("\n");

            const planRes = await generateWithPaidModel({
              paidAi,
              budgetState,
              model: paidModelId,
              thinkingLevel: paidThinkingLevel,
              systemInstruction: planSystem,
              contents: solvePrompt,
              responseSchema: PLAN_SCHEMA,
              timeoutMs: planTimeoutMs,
            });

            planProposal = planRes.parsed || {};
            if (planProposal.rootCause) {
              lastPlanSummary = planProposal.rootCause.slice(0, 600);
            }

            if (
              planProposal.cannotSolveReason &&
              planProposal.cannotSolveReason.trim().length > 0 &&
              (!planProposal.steps || planProposal.steps.length === 0)
            ) {
              solveRes = {
                model: planRes.model,
                tier: "paid",
                thinkingLevel: planRes.thinkingLevel,
                parsed: {
                  summary: planProposal.rootCause || "",
                  changelogEntry: "",
                  recommendedChannel: planProposal.recommendedChannel || "beta",
                  recommendedBump: planProposal.recommendedBump || "patch",
                  breakingChange: false,
                  cannotSolveReason: planProposal.cannotSolveReason.trim(),
                  edits: [],
                },
              };
            } else {
              // Stage B: Advisory Decision Model (`gemini-decision-1` via Decisions API v1beta)
              // Selects best approach, resolves design questions, scores risk, and calibrates channel.
              // NEVER vetoes paid execution or marks the issue ai-blocked — deterministic Lua/WoW checks verify the patch.
              if (!isPaidModelExhausted(budgetState, decisionModelId)) {
                try {
                  const { request: decisionReq, meta: decisionMeta } = buildPlanDecisionRequest({
                    issue,
                    plan: planProposal,
                    validationFeedback,
                    model: decisionModelId,
                  });
                  const decRes = await evaluateWithDecisionModel({
                    decisionsAi: paidDecisionsAi,
                    budgetState,
                    model: decisionReq.model,
                    input: decisionReq.input,
                    questions: decisionReq.questions,
                    timeoutMs: Math.min(2 * 60_000, Math.max(30_000, callTimeoutMs - planTimeoutMs)),
                  });

                  const decisionOutcome = interpretPlanDecisions(decRes.response, decisionMeta);
                  console.log(
                    `[Decision Model] ${decRes.model} -> approved=${decisionOutcome.approved}, needsCaution=${decisionOutcome.needsCaution}, P(ready)=${decisionOutcome.planReadyProbability.toFixed(2)}, risk=${decisionOutcome.riskScore.toFixed(2)}/3, approach=${decisionOutcome.selectedApproachId || "default"}, channel=${decisionOutcome.releaseChannel || "deferred"}, resolvedQuestions=${decisionOutcome.resolvedQuestions.length}`
                  );

                  if (decisionOutcome.needsCaution) {
                    console.warn(
                      `[Decision Model] Advisory concerns noted (${decisionOutcome.rejectionReason}); proceeding to paid ${paidModelId} execution with extra safety hardening & conservative alpha channel.`
                    );
                  }

                  lastDecisionChannel = decisionOutcome.releaseChannel || "";
                  decisionDirective = decisionOutcome.executionDirective || "";
                } catch (decErr) {
                  console.warn(
                    `[Decision Model] ${decisionModelId} unavailable (${String(decErr?.message || decErr).slice(0, 200)}); proceeding directly to paid ${paidModelId} execution with Plan Mode blueprint.`
                  );
                }
              } else {
                console.warn(
                  `[Decision Model] ${decisionModelId} daily quota exhausted; proceeding directly to paid ${paidModelId} execution with Plan Mode blueprint.`
                );
              }
              cachedPaidPlan = planProposal;
              cachedPaidDecisionDirective = decisionDirective;
            }
          }

          if (!solveRes) {
            // Merge any valid additional target files discovered during planning and ALWAYS load
            // every file referenced by the plan verbatim in FULL for Stage C execution!
            const planTargetFiles = (planProposal.targetFiles || []).filter(
              (p) => isAllowedEditPath(p) && fs.existsSync(path.join(REPO_ROOT, p))
            );
            const mergedTargets = [...new Set([...planTargetFiles, ...targetFiles])].slice(0, 8);
            targetFiles = mergedTargets;
            const stageCForceFull = [...new Set([...planTargetFiles, ...feedbackForcedFiles])];
            const stageCQuery = [
              queryForContext,
              planProposal.rootCause || "",
              ...(planProposal.steps || []),
            ]
              .filter(Boolean)
              .join("\n");
            activeFilesContext = codeIndex
              ? buildTargetedFilesContext(REPO_ROOT, targetFiles, {
                  index: codeIndex,
                  queryText: stageCQuery,
                  maxTotalChars: 280_000,
                  fullFileThreshold: 90_000,
                  forceFullFiles: stageCForceFull,
                }).text
              : readFilesContext(targetFiles, 280_000);

            // Stage C: Always execute the plan using paid Neon at configured thinking level (default HIGH)
            const executePrompt = [
              `Issue #${issue.number} [${priority.toUpperCase()}, complexity ${complexity}/5]: ${issue.title}`,
              `Description:\n${(issue.body || "").slice(0, 4500)}`,
              threadText ? `Comments:\n${threadText}` : "",
              memoryCtx.markdown || "",
              escalationContext,
              resumeContext,
              validationFeedback ? `PREVIOUS ATTEMPT FAILED — FIX THESE EXACT ERRORS:\n${validationFeedback}` : "",
              `PLAN MODE BLUEPRINT:\n${JSON.stringify(planProposal, null, 2)}`,
              decisionDirective,
              "Follow the selected approach, resolved design decisions, and any safety hardening notes above strictly. Prefer mode='replace_lines' using exact 1-based startLine/endLine from the 'N| ' source lines below (NEVER include 'N| ' prefixes in 'replace').",
              `Relevant Source Files:\n${activeFilesContext}`,
            ]
              .filter(Boolean)
              .join("\n\n");

            const execTimeoutMs = Math.max(2 * 60_000, callTimeoutMs - planTimeoutMs);
            solveRes = await generateWithPaidModel({
              paidAi,
              budgetState,
              model: paidModelId,
              thinkingLevel: paidThinkingLevel,
              systemInstruction: solveSystem,
              contents: executePrompt,
              responseSchema: PATCH_SCHEMA,
              timeoutMs: execTimeoutMs,
            });
          }
        } else {
          if (nextStep.attemptNumber === 1) {
            console.log(
              `[Solver] Escalating issue #${issue.number} to paid ${paidModelId} (${paidThinkingLevel}) after ${completedFreeAttempts} failed free-tier attempt(s).`
            );
          }
          solveRes = await generateWithPaidModel({
            paidAi,
            budgetState,
            model: paidModelId,
            thinkingLevel: paidThinkingLevel,
            systemInstruction: solveSystem,
            contents: solvePrompt,
            responseSchema: PATCH_SCHEMA,
            timeoutMs: callTimeoutMs,
          });
        }
      } else {
        const useFastDraft = freeDraftReview && nextStep.attemptNumber === 1;
        solveRes = await generateWithBudget({
          ai,
          budgetState,
          task: useFastDraft ? "solve_draft" : nextStep.attemptNumber >= 2 ? "solve_retry" : "solve",
          priority,
          complexity,
          attempt: nextStep.attemptNumber,
          systemInstruction: solveSystem,
          contents: solvePrompt,
          responseSchema: PATCH_SCHEMA,
          timeoutMs: callTimeoutMs,
        });
        solveRes.usedFastDraft = useFastDraft;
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
          `[Solver] Paid quota reached (${err.message}); saving WIP checkpoint on \`${wipBranch}\` and exiting cleanly.`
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
        continue;
      }
      if (err?.code === "INVALID_MODEL_JSON" || err instanceof SyntaxError) {
        validationFeedback = `Previous model response produced truncated/malformed JSON (${err.message.slice(0, 240)}). Emit compact surgical search/replace hunks (never dump whole files), or set cannotSolveReason with edits: [] if the root cause is outside Pluribus*/tools/.`;
        console.warn(`[Solver] ${validationFeedback}`);
        if (isPaidPhase) completedPaidAttempts++;
        else completedFreeAttempts++;
        continue;
      }
      if (isTransientUnavailableError(err)) {
        console.warn(
          `[Solver] Gemini API temporarily unavailable (503/high demand) on #${issue.number} (${err.message.slice(0, 200)}); saving WIP checkpoint on \`${wipBranch}\` and exiting cleanly.`
        );
        return saveWipPause({
          pauseReason: "api_unavailable",
          nextPhase: nextStep.phase,
          triggerImmediateContinuation: false,
        });
      }
      if (isPaidPhase) {
        validationFeedback = `Paid ${paidModelId}${usedPaidPlanMode ? ` Plan Mode + ${decisionModelId}` : ""} call failed: ${err.message}`;
        console.warn(`[Solver] ${validationFeedback}`);
        completedPaidAttempts++;
        continue;
      }
      throw err;
    }

    lastModelUsed = isPaidPhase
      ? usedPaidPlanMode
        ? `${solveRes.model} (Plan Mode · ${solveRes.thinkingLevel} + ${decisionModelId} · paid)`
        : `${solveRes.model} (${solveRes.thinkingLevel} · paid)`
      : `${solveRes.model} (${solveRes.thinkingLevel})`;
    const plan = solveRes.parsed || {};
    if (plan.summary) lastPlanSummary = plan.summary;

    if (plan.cannotSolveReason && plan.cannotSolveReason.trim().length > 0 && (!plan.edits || plan.edits.length === 0)) {
      lastCannotSolveReason = plan.cannotSolveReason.trim();
      const mentionsOmittedContext =
        /\b(slic(?:e|ed|er|ing)|omit(?:ted|ting)?|truncat(?:ed|ing)|verbatim lines|lines? \d+-\d+.*not provided|only provided .*lines)\b/i.test(
          lastCannotSolveReason
        );

      // Self-heal: NEVER mark ai-blocked solely because a file was sliced/omitted!
      // Pin the mentioned files into targetFiles + validationFeedback so the next attempt loads them in FULL.
      if (mentionsOmittedContext && ((isPaidPhase && completedPaidAttempts + 1 < paidMaxAttempts) || !isPaidPhase)) {
        const citedFiles = [
          ...new Set(
            (lastCannotSolveReason.match(/(?:Pluribus[A-Za-z0-9_]*|tools)\/[A-Za-z0-9_./-]+\.(?:lua|py|toc)/g) || []).filter(
              (p) => isAllowedEditPath(p) && fs.existsSync(path.join(REPO_ROOT, p))
            )
          ),
        ];
        if (citedFiles.length > 0) {
          targetFiles = [...new Set([...citedFiles, ...targetFiles])].slice(0, 8);
        }
        validationFeedback = `Previous attempt reported missing/sliced context (${lastCannotSolveReason}). The full verbatim contents of ${citedFiles.length > 0 ? citedFiles.join(", ") : "all target files"} are now loaded below — implement the exact search/replace fix.`;
        if (isPaidPhase) {
          completedPaidAttempts++;
          console.warn(`[Paid Attempt ${completedPaidAttempts}/${paidMaxAttempts}] Self-healing sliced context -> retrying with FULL files.`);
        } else {
          completedFreeAttempts++;
          console.warn(`[Free Attempt ${completedFreeAttempts}/${freeMaxAttempts}] Self-healing sliced context -> retrying with FULL files.`);
        }
        continue;
      }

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
      lastFailureWasPatchOnly = true;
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
    lastFailureWasPatchOnly = false;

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

    let finalChangedFiles = branchChangedNow;
    let reviewedChannel = "";

    // Free-tier Fast Draft -> Stronger Model Review & Correction pass
    // The fast model drafted the patch using cheap/abundant tokens and passed local Lua 5.1 + WoW Sim checks;
    // now a stronger model with higher thinking reviews ONLY the compact diff + touched files to approve or fix edge cases.
    if (!isPaidPhase && solveRes?.usedFastDraft) {
      partialEditsApplied = [...new Set([...partialEditsApplied, ...patchResult.changedFiles])];
      const draftDiff = getWipBranchDiffSummary(REPO_ROOT, "origin/main", 18_000);
      const touchedFilesContext = readFilesContext(finalChangedFiles, 65_000);
      const reviewSystem = [
        "You are the senior Lua 5.1 & Warcraft Forever 1.60.1 (Interface: 16001) code reviewer for the Pluribus Suite.",
        "A fast draft model wrote a candidate fix that already passed syntax and simulator checks.",
        "Inspect the issue, the git diff, and the touched files carefully for subtle bugs: nil-dereference edge cases, combat-lockdown/taint hazards, Lua 5.1 incompatibilities, missed requirements, or regressions.",
        "If the fix is solid and complete, set `approved=true` and `edits=[]` (keep reviewNotes concise).",
        "If anything needs correction or hardening, set `approved=false` and emit surgical `edits` against the CURRENT numbered files shown below (prefer `mode='replace_lines'` with exact `startLine`/`endLine`, WITHOUT `'N| '` prefixes in `replace`).",
      ].join("\n");
      const reviewPrompt = [
        `Issue #${issue.number} [${priority.toUpperCase()}, complexity ${complexity}/5]: ${issue.title}`,
        `Description:\n${(issue.body || "").slice(0, 3500)}`,
        `Draft Summary: ${plan.summary || "(none)"}`,
        draftDiff ? `Candidate Diff (already applied on WIP branch):\n\`\`\`diff\n${draftDiff}\n\`\`\`` : "",
        `Current Touched Source Files:\n${touchedFilesContext}`,
      ]
        .filter(Boolean)
        .join("\n\n");

      let reviewRes = null;
      try {
        reviewRes = await generateWithBudget({
          ai,
          budgetState,
          task: "solve_review",
          priority,
          complexity,
          attempt: nextStep.attemptNumber,
          systemInstruction: reviewSystem,
          contents: reviewPrompt,
          responseSchema: REVIEW_SCHEMA,
          timeoutMs: Math.min(8 * 60_000, callTimeoutMs),
        });
      } catch (err) {
        if (err?.code === "BUDGET_EXHAUSTED") {
          console.log(
            `[Solver] Daily free quota exhausted during code review on #${issue.number}; saving verified draft on WIP branch \`${wipBranch}\`.`
          );
          return saveWipPause({
            pauseReason: "quota_exhausted",
            nextPhase: nextStep.phase,
            triggerImmediateContinuation: false,
          });
        }
        if (isTransientUnavailableError(err)) {
          console.warn(
            `[Solver] Gemini API temporarily unavailable (503/high demand) during review on #${issue.number}; saving verified draft on WIP branch \`${wipBranch}\` cleanly.`
          );
          return saveWipPause({
            pauseReason: "api_unavailable",
            nextPhase: nextStep.phase,
            triggerImmediateContinuation: false,
          });
        }
        console.warn(`[Review] Non-fatal review error (${err.message}); escalating to retry attempt.`);
        validationFeedback = `Fast draft passed local checks, but reviewer call failed (${err.message}). Re-verify and refine the fix.`;
        completedFreeAttempts++;
        continue;
      }

      const review = reviewRes.parsed || {};
      if (VALID_CHANNELS.includes(String(review.recommendedChannel || "").toLowerCase())) {
        reviewedChannel = String(review.recommendedChannel).toLowerCase();
      }

      if (review.approved && (!review.edits || review.edits.length === 0)) {
        lastModelUsed = `${solveRes.model} (${solveRes.thinkingLevel}) -> reviewed by ${reviewRes.model} (${reviewRes.thinkingLevel})`;
        console.log(`[Review] Approved by ${reviewRes.model} (${reviewRes.thinkingLevel}): ${review.reviewNotes || "LGTM"}`);
      } else if (Array.isArray(review.edits) && review.edits.length > 0) {
        console.log(
          `[Review] ${reviewRes.model} (${reviewRes.thinkingLevel}) requested ${review.edits.length} correction edit(s): ${review.reviewNotes || ""}`
        );
        const reviewPatch = applyEditsAtomically(REPO_ROOT, review.edits);
        if (!reviewPatch.ok) {
          validationFeedback = `Reviewer (${reviewRes.model}) correction patch failed to apply:\n- ${reviewPatch.errors.join("\n- ")}\nReview notes: ${review.reviewNotes || ""}`;
          completedFreeAttempts++;
          console.warn(`[Free Attempt ${completedFreeAttempts}/${freeMaxAttempts}] ${validationFeedback}`);
          continue;
        }
        const reviewedFiles = [...new Set([...listWipChangedFiles(REPO_ROOT), ...reviewPatch.changedFiles])];
        const reviewLuaCheck = validateWorkspaceFiles(REPO_ROOT, reviewedFiles);
        if (!reviewLuaCheck.ok) {
          reviewPatch.rollback();
          validationFeedback = `Reviewer (${reviewRes.model}) correction failed Lua 5.1 / TOC validation:\n- ${reviewLuaCheck.errors.join("\n- ")}\nReview notes: ${review.reviewNotes || ""}`;
          completedFreeAttempts++;
          console.warn(`[Free Attempt ${completedFreeAttempts}/${freeMaxAttempts}] ${validationFeedback}`);
          continue;
        }
        const reviewExtraErrors = runExtraToolChecks(reviewedFiles);
        if (reviewExtraErrors.length > 0) {
          partialEditsApplied = [...new Set([...partialEditsApplied, ...reviewPatch.changedFiles])];
          validationFeedback = `Reviewer (${reviewRes.model}) correction failed CurseForge / WoW Simulator checks:\n- ${reviewExtraErrors.join("\n- ")}\nReview notes: ${review.reviewNotes || ""}`;
          completedFreeAttempts++;
          console.warn(`[Free Attempt ${completedFreeAttempts}/${freeMaxAttempts}] ${validationFeedback}`);
          continue;
        }
        finalChangedFiles = reviewedFiles;
        if (review.reviewNotes) {
          lastPlanSummary = `${plan.summary || ""} (Reviewed: ${review.reviewNotes})`.trim().slice(0, 600);
        }
        lastModelUsed = `${solveRes.model} (${solveRes.thinkingLevel}) -> corrected by ${reviewRes.model} (${reviewRes.thinkingLevel})`;
      } else {
        validationFeedback = `Reviewer (${reviewRes.model}) rejected fast draft without edits: ${review.reviewNotes || "Please address edge cases and re-verify."}`;
        completedFreeAttempts++;
        console.warn(`[Free Attempt ${completedFreeAttempts}/${freeMaxAttempts}] ${validationFeedback}`);
        continue;
      }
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
      changedFiles: finalChangedFiles,
      isProactiveAudit: false,
      recommendedChannel: lastDecisionChannel || reviewedChannel || plan.recommendedChannel,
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

    if (memoryState) {
      recordSolvedIssueMemory(
        memoryState,
        {
          issueNumber: issue.number,
          title: issue.title,
          summary: plan.summary || `Resolved issue #${issue.number}`,
          rootCause: lastPlanSummary,
          changedFiles: finalChangedFiles,
          addons,
          symbols: indexQuery.topFiles.flatMap((f) => (f.matchedSymbols || []).map((s) => s.name)),
        },
        new Date()
      );
    }

    return {
      solved: true,
      issueNumber: issue.number,
      wipBranch,
      summary: plan.summary || `Resolved issue #${issue.number}`,
      changelogEntry: plan.changelogEntry || `Fixed #${issue.number}: ${issue.title}`,
      changedFiles: [...new Set([...finalChangedFiles, ...versionInfo.updatedFiles])],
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

  const paidModeDesc = paidPlanMode
    ? `Plan Mode (\`${paidThinkingLevel}\`) + \`${decisionModelId}\``
    : `\`${paidThinkingLevel}\``;
  const paidNote = !paidAi
    ? `No \`GEMINI_PAID_API_KEY\` secret configured — add it in GitHub Actions Secrets to automatically retry failed issues with \`${paidModelId}\` in ${paidModeDesc}.`
    : !allowPaidForThisIssue
    ? `Paid escalation skipped by auto-audit spend guard (low/medium \`source:auto-audit\` issues stay free-tier only).`
    : !paidKeyUsable && completedPaidAttempts === 0
    ? `Configured \`GEMINI_PAID_API_KEY\` was unavailable or unauthorized, so paid escalation was skipped cleanly.`
    : `Escalated to paid \`${paidModelId}\` (${paidModeDesc}) for ${completedPaidAttempts} additional retry attempt(s), which also failed validation.`;

  await gh.addComment(
    issue.number,
    [
      AGENT_MARKER,
      `I attempted ${completedFreeAttempts} free-tier fix(es)${completedPaidAttempts ? ` and ${completedPaidAttempts} paid \`${paidModelId}\` (${paidModeDesc}) escalation retry(s)` : ""}, but automated Lua 5.1 / WoW Simulator / CurseForge verification did not pass:`,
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
  const codeIndexFile = process.env.CODE_INDEX_FILE || path.resolve(".ai-state/code-index.json");
  const memoryStateFile = process.env.MEMORY_STATE_FILE || path.resolve(".ai-state/memory.json");
  const requestedIssue = Number(process.env.ISSUE_NUMBER || 0);
  const promoteChannelRaw = String(process.env.PROMOTE_CHANNEL || "").trim().toLowerCase();
  const promoteChannel = VALID_CHANNELS.includes(promoteChannelRaw) ? promoteChannelRaw : "";
  const forcePaidNeon = String(process.env.FORCE_PAID_NEON || "").toLowerCase() === "true";

  const catalog = getModelCatalog(process.env);
  const budgetState = loadBudgetState(budgetFile, new Date(), catalog);
  let codeIndex = loadCodeIndex(codeIndexFile);
  const memoryState = loadMemoryState(memoryStateFile, new Date());
  const runSavings = { tokensSaved: 0, skippedFileLocate: false };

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
      const paidDecisionsAi = paidAi ? createDecisionsClient(process.env.GEMINI_PAID_API_KEY) : null;
      if (paidAi) {
        const paidPlanEnabled =
          String(process.env.GEMINI_PAID_PLAN_MODE ?? String(DEFAULT_PAID_PLAN_MODE)).toLowerCase() !== "false";
        const paidLvl = String(process.env.GEMINI_PAID_THINKING_LEVEL || DEFAULT_PAID_THINKING_LEVEL).trim().toUpperCase();
        const decModel = normalizeDecisionModelId(process.env.GEMINI_DECISION_MODEL || DEFAULT_DECISION_MODEL);
        console.log(
          `[Solver] Paid escalation token detected (${process.env.GEMINI_PAID_MODEL || "gemini-4-neon"} ${paidPlanEnabled ? `Plan Mode @ ${paidLvl} + ${decModel}` : `@ ${paidLvl}`} after failed free-tier attempts).`
        );
      }

      // Refresh incremental zero-token SHA-256 code index once per run
      const indexUpdate = buildOrUpdateCodeIndex(REPO_ROOT, codeIndex, new Date());
      codeIndex = indexUpdate.index;
      console.log(
        `[Index] ${indexUpdate.stats.totalFiles} files indexed (${indexUpdate.stats.reused} reused via SHA-256, ${indexUpdate.stats.reindexed} updated, ${indexUpdate.stats.removed} removed).`
      );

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
          paidDecisionsAi,
          gh,
          budgetState,
          codeIndex,
          memoryState,
          runSavings,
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
          `### Autonomous Solver: Saved WIP Progress on Branch \`${outcome.wipBranch}\`\n- Issue **#${outcome.issueNumber}** paused cleanly (\`${outcome.wipReason}\`) with partial edits and \`${WIP_HANDOFF_REL}\` saved on \`${outcome.wipBranch}\`.\n- ${outcome.handoff ? "Automatically handing off to a fresh runner now." : "Will automatically resume right where it left off on the next run."}\n\n${formatBudgetMarkdown(budgetState, new Date(), catalog)}\n\n${formatMemoryIndexMarkdown(codeIndex, memoryState, runSavings)}`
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
        `### Autonomous Solver: Tagged \`${outcome.version.tag}\` (\`${outcome.version.channel}\`)\n- ${outcome.summary}\n- In-game version broadcast: **${outcome.version.isRelease ? "ENABLED (release)" : "DISABLED (pre-release)"}**\n- Deployment: **${outcome.version.isRelease ? "Requires your approval in GitHub Actions (`curseforge-release` environment)" : "Automatic CurseForge + GitHub Pre-release"}**\n- Model: \`${outcome.modelUsed}\`\n\n${formatBudgetMarkdown(budgetState, new Date(), catalog)}\n\n${formatMemoryIndexMarkdown(codeIndex, memoryState, runSavings)}`
      );
    } else {
      appendSummary(
        `### Autonomous Solver: Idle / No Release\n- Reason: ${outcome?.reason || "No ready issues in queue"}\n\n${formatBudgetMarkdown(budgetState, new Date(), catalog)}\n\n${formatMemoryIndexMarkdown(codeIndex, memoryState, runSavings)}`
      );
    }
  } catch (err) {
    if (activeGh && activeIssueNumber > 0) {
      await activeGh.removeLabel(activeIssueNumber, "status:ai-in-progress").catch(() => {});
      clearActiveIssueMarker();
    }
    if (err?.code === "BUDGET_EXHAUSTED") {
      console.log("[Solver] All free-tier models exhausted for current PT day; will resume cleanly after PT midnight.");
      appendSummary(
        `### Autonomous Solver: Paused (Daily Free Quota Exhausted)\n${formatBudgetMarkdown(budgetState, new Date(), catalog)}\n\n${formatMemoryIndexMarkdown(codeIndex, memoryState, runSavings)}`
      );
      return;
    }
    if (isTransientUnavailableError(err)) {
      console.warn(`[Solver] Gemini API temporarily unavailable (503/high demand): ${err.message}; exiting cleanly for automatic retry.`);
      appendSummary(
        `### Autonomous Solver: Paused (Gemini API Temporarily Unavailable / 503 High Demand)\n- Released lock cleanly; the next scheduled run will resume automatically.\n\n${formatBudgetMarkdown(budgetState, new Date(), catalog)}\n\n${formatMemoryIndexMarkdown(codeIndex, memoryState, runSavings)}`
      );
      return;
    }
    throw err;
  } finally {
    budgetState.runsToday = (budgetState.runsToday || 0) + 1;
    saveBudgetState(budgetFile, budgetState, new Date());
    saveCodeIndex(codeIndexFile, codeIndex, new Date());
    saveMemoryState(memoryStateFile, memoryState, new Date());
  }
}

main().catch((err) => {
  console.error("[Solver Fatal]", err);
  process.exit(1);
});
