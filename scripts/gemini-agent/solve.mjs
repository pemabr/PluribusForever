import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Type } from "@google/genai";
import {
  getModelCatalog,
  loadBudgetState,
  saveBudgetState,
  shouldRunEndOfDaySweep,
  formatBudgetMarkdown,
} from "./budget.mjs";
import { createGeminiClient, generateWithBudget } from "./gemini-client.mjs";
import { createGitHubClient } from "./github-api.mjs";
import { rankIssuesForWork } from "./router.mjs";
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

const LOCATE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    files: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: "Up to 6 repository-relative file paths inside Pluribus* addon directories or tools/ that need to be read or modified.",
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
    if (addon === "PluribusDB") continue; // Generated locally on PC & pushed via new_db branch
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

async function solveIssue({ ai, gh, budgetState, issue, manifest, promoteChannel = "" }) {
  const { priority, complexity, addons } = extractLabelMeta(issue);
  const comments = await gh.listIssueComments(issue.number);
  const threadText = comments
    .slice(-8)
    .map((c) => `[${c.user?.login || "User"}]:\n${(c.body || "").slice(0, 1800)}`)
    .join("\n\n");

  await gh.ensureLabel("status:ai-in-progress", "c5def5", "Autonomous Gemini solver working on this issue");
  await gh.addLabels(issue.number, ["status:ai-in-progress"]);

  // Step 1: Locate ONLY the relevant files using ultra-cheap Tier 1 Flash-Lite
  const manifestLines = manifest
    .filter((f) => addons.length === 0 || addons.some((a) => f.path.startsWith(`${a}/`)) || f.path.startsWith("PluribusCore/"))
    .map((f) => `${f.path} (${Math.ceil(f.bytes / 1024)}KB)`)
    .join("\n");

  const locateRes = await generateWithBudget({
    ai,
    budgetState,
    task: "file_locate",
    priority,
    complexity: 1,
    systemInstruction:
      "You are locating files in the Pluribus WoW Addon Suite (Warcraft Forever 1.60.1, Lua 5.1). Return ONLY the 1-6 most relevant file paths needed to solve the issue so we conserve tokens.",
    contents: [
      `Issue #${issue.number}: ${issue.title}`,
      `Body:\n${(issue.body || "").slice(0, 4000)}`,
      threadText ? `Comments:\n${threadText}` : "",
      `Candidate Files:\n${manifestLines}`,
    ].join("\n\n"),
    responseSchema: LOCATE_SCHEMA,
  });

  const targetFiles = (locateRes.parsed?.files || [])
    .filter((p) => isAllowedEditPath(p) && fs.existsSync(path.join(REPO_ROOT, p)))
    .slice(0, 6);

  if (targetFiles.length === 0) {
    targetFiles.push("PluribusCore/Core/Utilities.lua");
  }

  let validationFeedback = "";
  let lastModelUsed = locateRes.model;

  // Step 2 & 3: Solve with routed tier + self-healing retry loop (escalates reasoning on attempt >= 2)
  for (let attempt = 1; attempt <= 3; attempt++) {
    const filesContext = readFilesContext(targetFiles);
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

    const solvePrompt = [
      `Issue #${issue.number} [${priority.toUpperCase()}, complexity ${complexity}/5]: ${issue.title}`,
      `Description:\n${(issue.body || "").slice(0, 4500)}`,
      threadText ? `Comments:\n${threadText}` : "",
      validationFeedback ? `PREVIOUS ATTEMPT FAILED VALIDATION — FIX THESE EXACT ERRORS:\n${validationFeedback}` : "",
      `Relevant Source Files:\n${filesContext}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const solveRes = await generateWithBudget({
      ai,
      budgetState,
      task: attempt >= 2 ? "solve_retry" : "solve",
      priority,
      complexity,
      attempt,
      systemInstruction: solveSystem,
      contents: solvePrompt,
      responseSchema: PATCH_SCHEMA,
    });

    lastModelUsed = `${solveRes.model} (${solveRes.thinkingLevel})`;
    const plan = solveRes.parsed || {};

    if (plan.cannotSolveReason && plan.cannotSolveReason.trim().length > 0 && (!plan.edits || plan.edits.length === 0)) {
      await gh.removeLabel(issue.number, "status:ai-in-progress");
      await gh.removeLabel(issue.number, "status:ready-for-ai");
      await gh.ensureLabel("status:ai-blocked", "5319e7", "Autonomous solver hit a blocker");
      await gh.addLabels(issue.number, ["status:ai-blocked"]);
      await gh.addComment(
        issue.number,
        `${AGENT_MARKER}\nI investigated this issue but could not resolve it safely via automated code edits:\n\n> ${plan.cannotSolveReason.trim()}\n\n<sub>Analyzed with \`${lastModelUsed}\`</sub>`
      );
      return { solved: false, reason: plan.cannotSolveReason };
    }

    const patchResult = applyEditsAtomically(REPO_ROOT, plan.edits);
    if (!patchResult.ok) {
      validationFeedback = `Patch application failed:\n- ${patchResult.errors.join("\n- ")}`;
      console.warn(`[Attempt ${attempt}] ${validationFeedback}`);
      continue;
    }

    const luaCheck = validateWorkspaceFiles(REPO_ROOT, patchResult.changedFiles);
    const pyErrors = runExtraToolChecks(patchResult.changedFiles);
    const allErrors = [...luaCheck.errors, ...pyErrors];

    if (allErrors.length > 0) {
      patchResult.rollback();
      validationFeedback = `Automated Lua 5.1 / TOC validation failed:\n- ${allErrors.join("\n- ")}`;
      console.warn(`[Attempt ${attempt}] ${validationFeedback}`);
      continue;
    }

    // Decide channel (alpha | beta | release) & smart monotonic SemVer version across all 11 TOCs + Constants.lua
    const currentVersion = readCurrentSuiteVersion(REPO_ROOT);
    const bumpType = chooseBumpTypeFromLabels(issue.labels, {
      recommendedBump: plan.recommendedBump,
      breakingChange: Boolean(plan.breakingChange),
    });
    const channel = chooseReleaseChannel({
      labels: issue.labels,
      complexity,
      changedFiles: patchResult.changedFiles,
      isProactiveAudit: false,
      recommendedChannel: plan.recommendedChannel,
      breakingChange: Boolean(plan.breakingChange),
      currentVersion,
      promoteChannel,
    });
    const versionInfo = bumpAllAddonVersions(REPO_ROOT, { bumpType, channel });

    // Re-validate Constants.lua and all 11 TOCs after version bump
    const postBumpCheck = validateWorkspaceFiles(REPO_ROOT, ["PluribusCore/Core/Constants.lua"]);
    if (!postBumpCheck.ok) {
      patchResult.rollback();
      throw new Error(`Post-version-bump validation failed: ${postBumpCheck.errors.join("; ")}`);
    }

    budgetState.solvedIssuesToday = (budgetState.solvedIssuesToday || 0) + 1;

    return {
      solved: true,
      issueNumber: issue.number,
      summary: plan.summary || `Resolved issue #${issue.number}`,
      changelogEntry: plan.changelogEntry || `Fixed #${issue.number}: ${issue.title}`,
      changedFiles: [...patchResult.changedFiles, ...versionInfo.updatedFiles],
      version: versionInfo,
      modelUsed: lastModelUsed,
    };
  }

  // All 3 attempts failed validation -> mark blocked transparently
  await gh.removeLabel(issue.number, "status:ai-in-progress");
  await gh.removeLabel(issue.number, "status:ready-for-ai");
  await gh.ensureLabel("status:ai-blocked", "5319e7", "Autonomous solver hit a blocker");
  await gh.addLabels(issue.number, ["status:ai-blocked"]);
  await gh.addComment(
    issue.number,
    `${AGENT_MARKER}\nI attempted 3 automated fixes (escalating reasoning depth), but automated Lua 5.1 verification rejected the patches:\n\n\`\`\`\n${validationFeedback.slice(0, 1200)}\n\`\`\`\n\n<sub>Last model tried: \`${lastModelUsed}\`</sub>`
  );
  return { solved: false, reason: "validation_failed" };
}

/**
 * Proactive End-of-Day Free-Tier Utilization Sweep:
 * Runs conservatively near Pacific Time midnight when >=30% daily tokens remain unused.
 * Always ships as an `alpha` pre-release (version broadcasting disabled) so stable players are never impacted!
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
    summary: `Promote Pluribus Suite from ${versionInfo.previous} to ${versionInfo.next} (${versionInfo.channel})`,
    changelogEntry: `Promoted build to ${versionInfo.channel.toUpperCase()} (${versionInfo.tag})`,
    changedFiles: versionInfo.updatedFiles,
    version: versionInfo,
    modelUsed: "manual-promotion (0 tokens)",
  };
}

async function main() {
  const budgetFile = process.env.BUDGET_STATE_FILE || path.resolve(".ai-state/budget.json");
  const requestedIssue = Number(process.env.ISSUE_NUMBER || 0);
  const promoteChannelRaw = String(process.env.PROMOTE_CHANNEL || "").trim().toLowerCase();
  const promoteChannel = VALID_CHANNELS.includes(promoteChannelRaw) ? promoteChannelRaw : "";

  const catalog = getModelCatalog(process.env);
  const budgetState = loadBudgetState(budgetFile, new Date(), catalog);

  setOutput("solved", "false");

  try {
    let outcome = null;

    // Fast path: manual channel promotion (no issue selected, promote_channel chosen)
    if (promoteChannel && requestedIssue === 0) {
      console.log(`[Solver] Manual channel promotion requested -> ${promoteChannel}`);
      outcome = runManualChannelPromotion(promoteChannel);
    } else {
      const gh = createGitHubClient();
      const ai = createGeminiClient();
      const manifest = listRepoAddonFiles();
      let targetIssue = null;

      if (requestedIssue > 0) {
        const iss = await gh.getIssue(requestedIssue);
        if (iss && iss.state === "open" && !iss.pull_request) {
          const names = new Set((iss.labels || []).map((l) => l.name.toLowerCase()));
          if (!names.has("status:needs-info") && !names.has("status:ai-in-progress")) {
            targetIssue = iss;
          }
        }
      } else {
        const openIssues = await gh.listOpenIssues();
        const ranked = rankIssuesForWork(openIssues);
        targetIssue = ranked[0] || null;
      }

      if (targetIssue) {
        console.log(`[Solver] Selected Issue #${targetIssue.number}: ${targetIssue.title}`);
        outcome = await solveIssue({ ai, gh, budgetState, issue: targetIssue, manifest, promoteChannel });
      } else {
        const sweep = shouldRunEndOfDaySweep(budgetState, new Date(), catalog);
        console.log(`[Solver] No ready issues. End-of-day sweep: ${sweep.run} (${sweep.reason})`);
        if (sweep.run) {
          outcome = await runProactiveAudit({ ai, budgetState, manifest });
        }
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
            `Resolved automatically and tagged as **\`${outcome.version.tag}\`** (\`${ch}\`).`,
            deployNote + rebuildNote,
            "",
            `**Summary:** ${outcome.summary}`,
            `**Modified files:** ${outcome.changedFiles
              .filter((f) => !f.endsWith(".toc") && !f.endsWith("Constants.lua"))
              .map((f) => `\`${f}\``)
              .join(", ")}`,
            "",
            `<sub>Solved autonomously with \`${outcome.modelUsed}\` · Passed Lua 5.1 & TOC 16001 validation</sub>`,
          ].join("\n")
        );
        await gh.closeIssue(outcome.issueNumber, "completed");
      }
    }

    if (outcome && outcome.solved) {
      setOutput("solved", "true");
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
