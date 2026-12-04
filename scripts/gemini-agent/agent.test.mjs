import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_MODEL_CATALOG,
  createEmptyBudgetState,
  normalizeBudgetState,
  getPacificDayKey,
  getHoursUntilPacificMidnight,
  getRemainingBudget,
  canSpend,
  recordUsage,
  recordRateLimit,
  shouldRunEndOfDaySweep,
  formatBudgetMarkdown,
} from "./budget.mjs";
import { selectModelRoute, rankIssuesForWork, THINKING_LEVELS } from "./router.mjs";
import { validateLuaSource, validateAllAddonTocs } from "./lua-validator.mjs";
import { isAllowedEditPath, applyEditsAtomically } from "./patcher.mjs";
import {
  bumpSemver,
  compareSemver,
  computeNextVersion,
  chooseBumpTypeFromLabels,
  chooseReleaseChannel,
  detectChannelFromTag,
  bumpAllAddonVersions,
} from "./version.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

test("Pacific Time midnight rollover archives history and resets daily counters", () => {
  const day1 = new Date("2026-12-02T20:00:00Z"); // 12:00 PST on Dec 2
  const day2 = new Date("2026-12-03T09:00:00Z"); // 01:00 PST on Dec 3

  assert.equal(getPacificDayKey(day1), "2026-12-02");
  assert.equal(getPacificDayKey(day2), "2026-12-03");
  assert.ok(getHoursUntilPacificMidnight(day1) > 11 && getHoursUntilPacificMidnight(day1) < 13);

  const st = createEmptyBudgetState(day1, DEFAULT_MODEL_CATALOG);
  recordUsage(st, "gemini-4-hydrogen", { promptTokenCount: 5000, candidatesTokenCount: 1500, totalTokenCount: 6500 }, day1);
  st.solvedIssuesToday = 2;

  const rolled = normalizeBudgetState(st, day2, DEFAULT_MODEL_CATALOG);
  assert.equal(rolled.pacificDay, "2026-12-03");
  assert.equal(rolled.models["gemini-4-hydrogen"].requestsToday, 0);
  assert.equal(rolled.models["gemini-4-hydrogen"].totalTokensToday, 0);
  assert.equal(rolled.solvedIssuesToday, 0);
  assert.equal(rolled.history.length, 1);
  assert.equal(rolled.history[0].solvedIssues, 2);
});

test("Budget tracker accounts exact tokens, minute cooldowns, and daily exhaustion calibration", () => {
  const now = new Date("2026-12-02T18:00:00Z");
  const st = createEmptyBudgetState(now, DEFAULT_MODEL_CATALOG);

  recordUsage(st, "gemini-3.1-flash-lite", { promptTokenCount: 3000, candidatesTokenCount: 800, totalTokenCount: 3800 }, now);
  const rem = getRemainingBudget(st, "gemini-3.1-flash-lite", now);
  assert.equal(rem.rpdUsed, 1);
  assert.equal(rem.rpdRemaining, DEFAULT_MODEL_CATALOG["gemini-3.1-flash-lite"].rpd - 1);
  assert.equal(rem.tpdUsed, 3800);
  assert.equal(canSpend(st, "gemini-3.1-flash-lite", 4000, now).ok, true);

  // Minute burst 429 puts model on short cooldown without exhausting day
  const rlMin = recordRateLimit(st, "gemini-3.1-flash-lite", "429 RESOURCE_EXHAUSTED requests per minute", 45, now);
  assert.equal(rlMin.kind, "minute_cooldown");
  assert.equal(canSpend(st, "gemini-3.1-flash-lite", 4000, now).reason, "cooldown");

  // Daily 429 calibrates observedDailyCap and marks dailyExhausted
  recordUsage(st, "gemini-4-hydrogen", { totalTokenCount: 10000 }, now);
  const rlDay = recordRateLimit(st, "gemini-4-hydrogen", "Quota exceeded for metric GenerateRequestsPerDay", null, now);
  assert.equal(rlDay.kind, "daily_exhausted");
  assert.equal(getRemainingBudget(st, "gemini-4-hydrogen", now).dailyExhausted, true);
  assert.equal(st.models["gemini-4-hydrogen"].observedDailyCap, 1);

  const md = formatBudgetMarkdown(st, now);
  assert.match(md, /Gemini Free-Tier Budget Status/);
  assert.match(md, /gemini-3\.1-flash-lite/);
  assert.match(md, /Daily Limit Reached/);
});

test("End-of-day sweep triggers only near Pacific midnight with ample remaining quota", () => {
  const midday = new Date("2026-12-02T20:00:00Z"); // 12:00 PST (12h left)
  const lateNight = new Date("2026-12-03T06:00:00Z"); // 22:00 PST (2h left)
  const stMid = createEmptyBudgetState(midday, DEFAULT_MODEL_CATALOG);
  const stLate = createEmptyBudgetState(lateNight, DEFAULT_MODEL_CATALOG);

  assert.equal(shouldRunEndOfDaySweep(stMid, midday).run, false);
  assert.equal(shouldRunEndOfDaySweep(stLate, lateNight).run, true);
});

test("Router assigns cheap tasks to Flash-Lite, escalates critical/retry to Hydrogen HIGH/XHIGH, and cascades on exhaustion", () => {
  const now = new Date("2026-12-02T20:00:00Z");
  const st = createEmptyBudgetState(now, DEFAULT_MODEL_CATALOG);

  const triageRoute = selectModelRoute(st, { task: "triage", priority: "critical", complexity: 5, now });
  assert.equal(triageRoute[0].model, "gemini-3.1-flash-lite");
  assert.equal(triageRoute[0].thinkingLevel, THINKING_LEVELS.LOW);

  const retryRoute = selectModelRoute(st, { task: "solve_retry", priority: "high", complexity: 4, attempt: 2, now });
  assert.equal(retryRoute[0].model, "gemini-4-hydrogen");
  assert.equal(retryRoute[0].thinkingLevel, THINKING_LEVELS.XHIGH);

  st.models["gemini-4-hydrogen"].requestsToday = 220; // 12% left
  const scarceSimple = selectModelRoute(st, { task: "solve", priority: "medium", complexity: 2, attempt: 1, now });
  assert.equal(scarceSimple[0].model, "gemini-3.1-flash-lite");

  st.models["gemini-4-hydrogen"].dailyExhausted = true;
  const fallbackRoute = selectModelRoute(st, { task: "solve", priority: "critical", complexity: 5, attempt: 1, now });
  assert.equal(fallbackRoute.length, 1);
  assert.equal(fallbackRoute[0].model, "gemini-3.1-flash-lite");
});

test("Issue ranker prioritizes critical bugs and excludes needs-info/in-progress/blocked issues", () => {
  const ranked = rankIssuesForWork([
    { number: 1, labels: [{ name: "status:ready-for-ai" }, { name: "priority:low" }, { name: "type:enhancement" }] },
    { number: 2, labels: [{ name: "status:needs-info" }, { name: "priority:critical" }, { name: "type:bug" }] },
    { number: 3, labels: [{ name: "status:ready-for-ai" }, { name: "priority:critical" }, { name: "type:bug" }] },
    { number: 4, labels: [{ name: "status:ready-for-ai" }, { name: "priority:high" }, { name: "type:bug" }] },
  ]);
  assert.deepEqual(
    ranked.map((i) => i.number),
    [3, 4, 1]
  );
});

test("Patcher sandbox protects PluribusDB/, ExtractedNavMesh.lua, workflows, and rolls back atomically", () => {
  // Allowed: runtime addons & Python generator scripts in tools/
  assert.equal(isAllowedEditPath("PluribusCore/Init.lua"), true);
  assert.equal(isAllowedEditPath("PluribusNavigation/Modules/HiveNavigation.lua"), true);
  assert.equal(isAllowedEditPath("tools/build_navmesh.py"), true);

  // Blocked: generated DB addon & NavMesh data, workflows, agent scripts, secrets, traversal
  assert.equal(isAllowedEditPath("PluribusDB/Init.lua"), false);
  assert.equal(isAllowedEditPath("PluribusDB/Data/NavMesh.lua"), false);
  assert.equal(isAllowedEditPath("PluribusDB/Data/Items.lua"), false);
  assert.equal(isAllowedEditPath("PluribusNavigation/Data/ExtractedNavMesh.lua"), false);
  assert.equal(isAllowedEditPath(".github/workflows/gemini-autonomous-solver.yml"), false);
  assert.equal(isAllowedEditPath("scripts/gemini-agent/solve.mjs"), false);
  assert.equal(isAllowedEditPath("PluribusCore/../../.env"), false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pluribus-patch-"));
  const modDir = path.join(tmp, "PluribusCore");
  fs.mkdirSync(modDir, { recursive: true });
  const target = path.join(modDir, "Test.lua");
  fs.writeFileSync(target, "local x = 1\nreturn x\n", "utf8");

  const failRes = applyEditsAtomically(tmp, [
    { path: "PluribusCore/Test.lua", mode: "replace", search: "local x = 1", replace: "local x = 2" },
    { path: "PluribusCore/Test.lua", mode: "replace", search: "NON_EXISTENT", replace: "boom" },
  ]);
  assert.equal(failRes.ok, false);
  assert.equal(fs.readFileSync(target, "utf8"), "local x = 1\nreturn x\n");

  const okRes = applyEditsAtomically(tmp, [
    { path: "PluribusCore/Test.lua", mode: "replace", search: "local x = 1", replace: "local x = 42" },
  ]);
  assert.equal(okRes.ok, true);
  assert.equal(fs.readFileSync(target, "utf8"), "local x = 42\nreturn x\n");
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("Lua 5.1 validator catches syntax bugs and validates modified Constants.lua, HiveComms.lua & all 11 TOCs", () => {
  assert.equal(validateLuaSource("local function foo(a)\n  if a then return a + 1 end\nend\n", "ok.lua").ok, true);
  assert.equal(validateLuaSource("local function broken(\n  return 1\nend\n", "bad.lua").ok, false);
  assert.equal(validateLuaSource("local x = 10 // 3\n", "lua53.lua").ok, false);

  const constSrc = fs.readFileSync(path.join(REPO_ROOT, "PluribusCore/Core/Constants.lua"), "utf8");
  const commsSrc = fs.readFileSync(path.join(REPO_ROOT, "PluribusCore/Hive/HiveComms.lua"), "utf8");
  assert.equal(validateLuaSource(constSrc, "PluribusCore/Core/Constants.lua").ok, true);
  assert.equal(validateLuaSource(commsSrc, "PluribusCore/Hive/HiveComms.lua").ok, true);
  assert.match(constSrc, /PLURIBUS_RELEASE_CHANNEL/);
  assert.match(constSrc, /PLURIBUS_IS_RELEASE/);
  assert.match(commsSrc, /function PluribusHive:IsReleaseBuild\(\)/);
  assert.match(commsSrc, /function PluribusHive:GetBroadcastVersion\(\)/);

  const tocRes = validateAllAddonTocs(REPO_ROOT);
  assert.equal(tocRes.ok, true, `TOC errors: ${tocRes.errors.join("; ")}`);
});

test("Smart SemVer progression is strictly monotonic across alpha, beta, minor upgrades, and stable release", () => {
  assert.equal(chooseBumpTypeFromLabels([{ name: "type:bug" }]), "patch");
  assert.equal(chooseBumpTypeFromLabels([{ name: "type:enhancement" }]), "minor");
  assert.equal(chooseBumpTypeFromLabels([{ name: "type:bug" }], { breakingChange: true }), "major");
  assert.equal(bumpSemver("2.2.0", "patch"), "2.2.1");
  assert.equal(bumpSemver("2.2.0", "minor"), "2.3.0");

  // Full smart progression chain:
  const s1 = computeNextVersion("2.2.0", { bumpType: "patch", channel: "alpha" });
  assert.equal(s1, "2.2.1-alpha.1");
  const s2 = computeNextVersion(s1, { bumpType: "patch", channel: "alpha" });
  assert.equal(s2, "2.2.1-alpha.2");
  const s3 = computeNextVersion(s2, { bumpType: "minor", channel: "alpha" });
  assert.equal(s3, "2.3.0-alpha.1");
  const s4 = computeNextVersion(s3, { bumpType: "patch", channel: "beta" });
  assert.equal(s4, "2.3.0-beta.1");
  const s5 = computeNextVersion(s4, { bumpType: "patch", channel: "beta" });
  assert.equal(s5, "2.3.0-beta.2");
  const s6 = computeNextVersion(s5, { bumpType: "patch", channel: "release" });
  assert.equal(s6, "2.3.0");
  // Beta -> alpha preserves strict monotonicity by advancing base version:
  const sBetaToAlpha = computeNextVersion("2.3.0-beta.2", { bumpType: "patch", channel: "alpha" });
  assert.equal(sBetaToAlpha, "2.3.1-alpha.1");

  const chain = ["2.2.0", s1, s2, s3, s4, s5, s6, sBetaToAlpha];
  for (let i = 1; i < chain.length; i++) {
    assert.equal(compareSemver(chain[i], chain[i - 1]), 1, `Expected ${chain[i]} > ${chain[i - 1]}`);
  }

  assert.equal(detectChannelFromTag("v2.3.0-alpha.1"), "alpha");
  assert.equal(detectChannelFromTag("v2.3.0-beta.2"), "beta");
  assert.equal(detectChannelFromTag("v2.3.0"), "release");
});

test("Release channel classifier picks alpha/beta/release safely and supports overrides", () => {
  // Proactive audit is always alpha
  assert.equal(chooseReleaseChannel({ isProactiveAudit: true, complexity: 1, changedFiles: ["PluribusCore/Init.lua"] }), "alpha");

  // New feature or high complexity -> alpha
  assert.equal(chooseReleaseChannel({ labels: ["type:enhancement"], complexity: 2, changedFiles: ["PluribusGear/Init.lua"] }), "alpha");
  assert.equal(chooseReleaseChannel({ labels: ["type:bug"], complexity: 4, changedFiles: ["PluribusRaid/Init.lua"] }), "alpha");

  // Standard multi-file or medium complexity bug -> beta
  assert.equal(
    chooseReleaseChannel({ labels: ["type:bug"], complexity: 3, changedFiles: ["PluribusGear/Init.lua"], currentVersion: "2.2.0" }),
    "beta"
  );

  // Small surgical hotfix -> release (awaits human approval in workflow)
  assert.equal(
    chooseReleaseChannel({
      labels: ["type:bug", "priority:critical"],
      complexity: 1,
      changedFiles: ["PluribusCore/Init.lua"],
      recommendedChannel: "release",
      currentVersion: "2.2.0",
    }),
    "release"
  );

  // Explicit label & manual promotion overrides
  assert.equal(chooseReleaseChannel({ labels: ["release:stable", "type:enhancement"], complexity: 5 }), "release");
  assert.equal(chooseReleaseChannel({ promoteChannel: "beta", isProactiveAudit: true }), "beta");
});

test("bumpAllAddonVersions updates TOCs and Constants.lua release channel in sync (disabling broadcast on alpha/beta)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pluribus-ver-"));
  fs.mkdirSync(path.join(tmp, "PluribusCore", "Core"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "PluribusDB"), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, "PluribusCore", "PluribusCore.toc"),
    "## Interface: 16001\n## Version: 2.2.0\nCore/Constants.lua\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(tmp, "PluribusDB", "PluribusDB.toc"),
    "## Interface: 16001\n## Version: 2.2.0\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(tmp, "PluribusCore", "Core", "Constants.lua"),
    'PLURIBUS_SUITE_VERSION = "2.2.0"\nPLURIBUS_RELEASE_CHANNEL = "release" -- "alpha" | "beta" | "release"\nPLURIBUS_IS_RELEASE = (PLURIBUS_RELEASE_CHANNEL == "release")\n',
    "utf8"
  );

  // 1. Bump to alpha -> disables version broadcasting via PLURIBUS_RELEASE_CHANNEL = "alpha"
  const alphaRes = bumpAllAddonVersions(tmp, { bumpType: "minor", channel: "alpha" });
  assert.equal(alphaRes.next, "2.3.0-alpha.1");
  assert.equal(alphaRes.channel, "alpha");
  assert.equal(alphaRes.isRelease, false);
  const constAlpha = fs.readFileSync(path.join(tmp, "PluribusCore", "Core", "Constants.lua"), "utf8");
  assert.match(constAlpha, /PLURIBUS_SUITE_VERSION = "2\.3\.0-alpha\.1"/);
  assert.match(constAlpha, /PLURIBUS_RELEASE_CHANNEL = "alpha"/);

  // 2. Promote to release -> re-enables version broadcasting
  const relRes = bumpAllAddonVersions(tmp, { bumpType: "patch", channel: "release" });
  assert.equal(relRes.next, "2.3.0");
  assert.equal(relRes.channel, "release");
  assert.equal(relRes.isRelease, true);
  const constRel = fs.readFileSync(path.join(tmp, "PluribusCore", "Core", "Constants.lua"), "utf8");
  assert.match(constRel, /PLURIBUS_SUITE_VERSION = "2\.3\.0"/);
  assert.match(constRel, /PLURIBUS_RELEASE_CHANNEL = "release"/);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("Multi-project CurseForge routing resolves TOC, curseforge-projects.json, and env overrides per addon", async () => {
  const { resolveCurseForgeProjectMap, buildCurseForgeUploadPlan } = await import("./curseforge-upload.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pluribus-cf-"));
  fs.mkdirSync(path.join(tmp, "PluribusCore"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "PluribusNavigation"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "PluribusDB"), { recursive: true });

  fs.writeFileSync(
    path.join(tmp, "PluribusCore", "PluribusCore.toc"),
    "## Interface: 16001\n## Version: 2.3.0-beta.1\n## X-Curse-Project-ID: 100001\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(tmp, "PluribusNavigation", "PluribusNavigation.toc"),
    "## Interface: 16001\n## Version: 2.3.0-beta.1\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(tmp, "PluribusDB", "PluribusDB.toc"),
    "## Interface: 16001\n## Version: 2.3.0-beta.1\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(tmp, "curseforge-projects.json"),
    JSON.stringify({ PluribusNavigation: "200002", PluribusDB: "300003" }),
    "utf8"
  );

  // Env overrides JSON which overrides TOC
  const map = resolveCurseForgeProjectMap(tmp, {
    CURSEFORGE_PROJECTS_JSON: JSON.stringify({ PluribusNavigation: 999999 }),
  });
  assert.equal(map.PluribusCore, "100001");
  assert.equal(map.PluribusNavigation, "999999");
  assert.equal(map.PluribusDB, "300003");

  // Upload plan routes ONLY the changed addons to their exact respective CurseForge project IDs
  const { plan } = buildCurseForgeUploadPlan({
    meta: {
      tag: "v2.3.0-beta.1",
      channel: "beta",
      targetAddons: ["PluribusNavigation", "PluribusDB"],
      addonZips: {
        PluribusCore: "PluribusCore-v2.3.0-beta.1.zip",
        PluribusNavigation: "PluribusNavigation-v2.3.0-beta.1.zip",
        PluribusDB: "PluribusDB-v2.3.0-beta.1.zip",
      },
    },
    projectMap: map,
  });

  assert.equal(plan.length, 2);
  assert.deepEqual(
    plan.map((p) => [p.addon, p.projectId, p.zipName, p.releaseType]),
    [
      ["PluribusNavigation", "999999", "PluribusNavigation-v2.3.0-beta.1.zip", "beta"],
      ["PluribusDB", "300003", "PluribusDB-v2.3.0-beta.1.zip", "beta"],
    ]
  );

  // Single merged CurseForge project mode (CurseForge "Merge Projects" policy)
  const singleMap = resolveCurseForgeProjectMap(tmp, { CURSEFORGE_PROJECT_ID: "555555" });
  delete singleMap.PluribusCore;
  delete singleMap.PluribusNavigation;
  delete singleMap.PluribusDB;
  const singlePlan = buildCurseForgeUploadPlan({
    meta: {
      tag: "v2.3.0-beta.1",
      channel: "beta",
      suiteZip: "PluribusSuite-v2.3.0-beta.1.zip",
      targetAddons: ["PluribusNavigation"],
      addonZips: { PluribusNavigation: "PluribusNavigation-v2.3.0-beta.1.zip" },
    },
    projectMap: singleMap,
  });
  assert.equal(singlePlan.plan.length, 1);
  assert.equal(singlePlan.plan[0].addon, "PluribusSuite");
  assert.equal(singlePlan.plan[0].projectId, "555555");

  // Optional standalone variant files attached to the SAME merged project
  const variantPlan = buildCurseForgeUploadPlan({
    meta: {
      tag: "v2.3.0-beta.1",
      channel: "beta",
      suiteZip: "PluribusSuite-v2.3.0-beta.1.zip",
      targetAddons: ["PluribusNavigation"],
      addonZips: { PluribusNavigation: "PluribusNavigation-v2.3.0-beta.1.zip" },
    },
    projectMap: { ...singleMap, _uploadStandaloneVariants: true },
  });
  assert.equal(variantPlan.plan.length, 2);
  assert.equal(variantPlan.plan[1].projectId, "555555");

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("CI failure reporter detects affected addons, builds labeled issue payloads, and blocks infinite bot loops", async () => {
  const {
    CI_ISSUE_MARKER,
    detectAffectedAddonsFromLogs,
    shouldAutoDispatchSolver,
    buildFailureIssuePayload,
  } = await import("./report-ci-failure.mjs");

  const sampleLog = [
    "[FAIL] PluribusNavigation/Modules/HiveNavigation.lua:142: ADDON_ACTION_BLOCKED during combat lockdown",
    "[FAIL] PluribusEconomy/Modules/HiveMarket.lua:88: attempt to index field 'price' (a nil value)",
  ].join("\n");

  const detected = detectAffectedAddonsFromLogs(sampleLog);
  assert.deepEqual(detected, ["PluribusEconomy", "PluribusNavigation"]);

  const payload = buildFailureIssuePayload({
    failedChecks: ["WoW 1.60.1 API Simulator"],
    logExcerpts: { "WoW 1.60.1 API Simulator": sampleLog },
    sha: "abcdef1234567890",
    refName: "main",
    workflowName: "WoW API Simulator & CurseForge Compliance Gate",
    runUrl: "https://github.com/org/repo/actions/runs/42",
  });
  assert.match(payload.title, /\[CI Failure\] WoW 1\.60\.1 API Simulator failed on main \(abcdef1\)/);
  assert.ok(payload.body.includes(CI_ISSUE_MARKER));
  assert.ok(payload.body.includes("ADDON_ACTION_BLOCKED"));
  assert.ok(payload.labels.includes("type:bug"));
  assert.ok(payload.labels.includes("priority:critical"));
  assert.ok(payload.labels.includes("status:ready-for-ai"));
  assert.ok(payload.labels.includes("source:ci-failure"));
  assert.ok(payload.labels.includes("addon:PluribusNavigation"));
  assert.ok(payload.labels.includes("addon:PluribusEconomy"));

  // Loop-breaker rules:
  assert.equal(
    shouldAutoDispatchSolver({ actor: "human-dev", commitMessage: "feat: tweak map pin", sha: "111222333" }).dispatch,
    true
  );
  assert.equal(
    shouldAutoDispatchSolver({ actor: "pluribus-gemini-bot[bot]", commitMessage: "fix: patch" }).dispatch,
    false
  );
  assert.equal(
    shouldAutoDispatchSolver({ actor: "human-dev", commitMessage: "fix(nav): guard combat [ai-solved]" }).dispatch,
    false
  );
  assert.equal(
    shouldAutoDispatchSolver({
      actor: "human-dev",
      commitMessage: "feat: test",
      existingIssue: { labels: [{ name: "status:ai-in-progress" }], body: "" },
      sha: "999888777",
    }).dispatch,
    false
  );
  assert.equal(
    shouldAutoDispatchSolver({
      actor: "human-dev",
      commitMessage: "feat: test",
      existingIssue: { labels: [{ name: "source:ci-failure" }], body: "commit `abcdef1`" },
      sha: "abcdef1234567890",
    }).dispatch,
    false
  );
});

test("Timeout checkpoints, stale-lock recovery, and 3-failure free-to-paid Neon XHIGH escalation work end-to-end", async () => {
  const {
    parseSolverCheckpoint,
    formatSolverCheckpointComment,
    getTimeBudgetStatus,
    decideNextSolvePhase,
    findStaleInProgressIssues,
    buildPaidNeonRequestConfig,
  } = await import("./checkpoint.mjs");
  const { recordPaidUsage } = await import("./budget.mjs");

  // 1. Free-tier MUST fail 3 times before paid gemini-4-neon is involved
  assert.deepEqual(
    decideNextSolvePhase({ completedFreeAttempts: 0, completedPaidAttempts: 0, hasPaidKey: true }),
    { phase: "free", attemptNumber: 1, totalInPhase: 3 }
  );
  assert.deepEqual(
    decideNextSolvePhase({ completedFreeAttempts: 1, completedPaidAttempts: 0, hasPaidKey: true }),
    { phase: "free", attemptNumber: 2, totalInPhase: 3 }
  );
  assert.deepEqual(
    decideNextSolvePhase({ completedFreeAttempts: 2, completedPaidAttempts: 0, hasPaidKey: true }),
    { phase: "free", attemptNumber: 3, totalInPhase: 3 }
  );
  // After 3 failed free attempts -> escalate to paid Neon (2 attempts)
  assert.deepEqual(
    decideNextSolvePhase({ completedFreeAttempts: 3, completedPaidAttempts: 0, hasPaidKey: true }),
    { phase: "paid_neon", attemptNumber: 1, totalInPhase: 2 }
  );
  assert.deepEqual(
    decideNextSolvePhase({ completedFreeAttempts: 3, completedPaidAttempts: 1, hasPaidKey: true }),
    { phase: "paid_neon", attemptNumber: 2, totalInPhase: 2 }
  );
  assert.deepEqual(
    decideNextSolvePhase({ completedFreeAttempts: 3, completedPaidAttempts: 2, hasPaidKey: true }),
    { phase: "exhausted", attemptNumber: 0, totalInPhase: 0 }
  );
  // Without paid key, stops cleanly after 3 free attempts
  assert.deepEqual(
    decideNextSolvePhase({ completedFreeAttempts: 3, completedPaidAttempts: 0, hasPaidKey: false }),
    { phase: "exhausted", attemptNumber: 0, totalInPhase: 0 }
  );

  // 2. Checkpoint comment round-trip preserves failed counts, files & feedback
  const cpBody = formatSolverCheckpointComment({
    targetFiles: ["PluribusNavigation/Modules/HivePathfinder.lua"],
    completedFreeAttempts: 3,
    completedPaidAttempts: 0,
    handoffCount: 1,
    lastValidationFeedback: "WoW simulator: nil dereference on line 412",
    lastModelUsed: "gemini-4-hydrogen (XHIGH)",
    phase: "paid_neon",
  });
  const parsed = parseSolverCheckpoint([{ body: "unrelated comment" }, { body: cpBody }]);
  assert.equal(parsed.completedFreeAttempts, 3);
  assert.equal(parsed.completedPaidAttempts, 0);
  assert.equal(parsed.handoffCount, 1);
  assert.equal(parsed.phase, "paid_neon");
  assert.deepEqual(parsed.targetFiles, ["PluribusNavigation/Modules/HivePathfinder.lua"]);
  assert.match(parsed.lastValidationFeedback, /line 412/);

  // 3. Soft time budget triggers handoff cleanly when headroom is below 10 min
  const start = 1_000_000;
  assert.equal(getTimeBudgetStatus({ startedAtMs: start, nowMs: start + 20 * 60_000 }).canStartAttempt, true);
  assert.equal(getTimeBudgetStatus({ startedAtMs: start, nowMs: start + 36 * 60_000 }).canStartAttempt, false);

  // 4. Stale lock detector finds stuck in-progress issues >= 90 min old and ignores active ones
  const nowMs = Date.parse("2026-12-03T18:00:00Z");
  const stale = findStaleInProgressIssues(
    [
      { number: 10, state: "open", labels: [{ name: "status:ai-in-progress" }], updated_at: "2026-12-03T16:00:00Z" },
      { number: 11, state: "open", labels: [{ name: "status:ai-in-progress" }], updated_at: "2026-12-03T17:30:00Z" },
      { number: 12, state: "open", labels: [{ name: "status:ready-for-ai" }], updated_at: "2026-12-03T12:00:00Z" },
    ],
    nowMs
  );
  assert.deepEqual(
    stale.map((s) => s.issue.number),
    [10]
  );

  // 5. Paid Neon request config defaults to gemini-4-neon + HIGH (Plan Mode), clamps MINIMAL->LOW on Gemini 4, allows explicit XHIGH override, and uses no deprecated params
  const builtDefault = buildPaidNeonRequestConfig({
    model: "gemini-4-neon",
    systemInstruction: "sys",
    responseSchema: { type: "OBJECT", properties: {} },
  });
  assert.equal(builtDefault.modelId, "gemini-4-neon");
  assert.equal(builtDefault.thinkingLevel, "HIGH");
  assert.equal(builtDefault.config.thinkingConfig.thinkingLevel, "HIGH");
  assert.equal(builtDefault.config.thinkingConfig.thinkingBudget, undefined);
  assert.equal(builtDefault.config.temperature, undefined);
  assert.equal(builtDefault.config.responseMimeType, "application/json");

  const builtMinimalClamped = buildPaidNeonRequestConfig({
    model: "gemini-4-neon",
    thinkingLevel: "MINIMAL",
  });
  assert.equal(builtMinimalClamped.thinkingLevel, "LOW");

  const builtXHigh = buildPaidNeonRequestConfig({
    model: "gemini-4-neon",
    thinkingLevel: "XHIGH",
  });
  assert.equal(builtXHigh.thinkingLevel, "XHIGH");

  const st = createEmptyBudgetState(new Date("2026-12-03T18:00:00Z"), DEFAULT_MODEL_CATALOG);
  recordPaidUsage(st, "gemini-4-neon", {
    promptTokenCount: 12000,
    candidatesTokenCount: 800,
    thoughtsTokenCount: 6000,
    totalTokenCount: 18800,
  });
  assert.equal(st.paidModels["gemini-4-neon"].requestsToday, 1);
  assert.equal(st.paidModels["gemini-4-neon"].thoughtTokensToday, 6000);
  assert.equal(st.models["gemini-4-hydrogen"].requestsToday, 0);
  assert.match(formatBudgetMarkdown(st, new Date("2026-12-03T18:00:00Z")), /Paid Escalation Usage/);
});

test("WIP branch manager saves partial edits and .ai-wip/handoff.json across pauses and removes .ai-wip before merge", async () => {
  const { execFileSync } = await import("node:child_process");
  const {
    WIP_HANDOFF_REL,
    getWipBranchName,
    writeWipHandoffFile,
    readWipHandoffFile,
    removeWipArtifacts,
    prepareIssueWipBranch,
    listWipChangedFiles,
    getWipBranchDiffSummary,
  } = await import("./wip-branch.mjs");

  assert.equal(getWipBranchName(42), "ai/issue-42");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pluribus-wip-"));
  const git = (...args) => execFileSync("git", args, { cwd: tmp, encoding: "utf8" }).trim();

  git("init", "-b", "main");
  git("config", "user.name", "Test Bot");
  git("config", "user.email", "test@example.com");

  fs.mkdirSync(path.join(tmp, "PluribusCore"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "PluribusCore", "Init.lua"), "local x = 1\n", "utf8");
  git("add", ".");
  git("commit", "-m", "initial");

  // 1. Open WIP branch ai/issue-42 from main
  const b1 = prepareIssueWipBranch(tmp, 42);
  assert.equal(b1.branch, "ai/issue-42");
  assert.equal(b1.resumedFromRemote, false);
  assert.equal(b1.handoff, null);

  // 2. Apply partial valid edit + write `.ai-wip/handoff.json` on quota exhaustion
  fs.writeFileSync(path.join(tmp, "PluribusCore", "Init.lua"), "local x = 2\n", "utf8");
  writeWipHandoffFile(tmp, {
    issueNumber: 42,
    branch: b1.branch,
    targetFiles: ["PluribusCore/Init.lua"],
    completedFreeAttempts: 1,
    completedPaidAttempts: 0,
    pauseReason: "quota_exhausted",
    lastValidationFeedback: "WoW simulator: remaining check on line 10",
    partialEditsApplied: ["PluribusCore/Init.lua"],
  });
  git("add", ".");
  git("commit", "-m", "wip(#42): save checkpoint");

  // 3. Switch back to main -> main is untouched and has zero .ai-wip files
  git("checkout", "main");
  assert.equal(fs.readFileSync(path.join(tmp, "PluribusCore", "Init.lua"), "utf8"), "local x = 1\n");
  assert.equal(fs.existsSync(path.join(tmp, WIP_HANDOFF_REL)), false);

  // 4. Resume WIP branch -> reads `.ai-wip/handoff.json`, sees partial diff & changed files (excluding .ai-wip, node_modules & lockfiles)
  fs.mkdirSync(path.join(tmp, "node_modules", "foo"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "node_modules", "foo", "index.js"), "module.exports = 1;\n", "utf8");
  fs.writeFileSync(path.join(tmp, "package-lock.json"), "{}\n", "utf8");
  const b2 = prepareIssueWipBranch(tmp, 42);
  assert.equal(b2.resumedFromRemote, true);
  assert.equal(b2.handoff.completedFreeAttempts, 1);
  assert.equal(b2.handoff.pauseReason, "quota_exhausted");
  assert.deepEqual(listWipChangedFiles(tmp, "main"), ["PluribusCore/Init.lua"]);
  assert.match(getWipBranchDiffSummary(tmp, "main"), /\+local x = 2/);

  // 5. Remove .ai-wip before merging into main -> main gets the fix and ZERO .ai-wip files
  assert.equal(removeWipArtifacts(tmp), true);
  git("rm", "-rf", "--ignore-unmatch", ".ai-wip");
  fs.writeFileSync(path.join(tmp, "PluribusCore", "Init.lua"), "local x = 3\n", "utf8");
  git("add", "PluribusCore/Init.lua");
  git("commit", "-m", "Fix #42: final verified patch");

  git("checkout", "main");
  git("merge", "--no-ff", "ai/issue-42", "-m", "Merge fix #42");
  assert.equal(fs.readFileSync(path.join(tmp, "PluribusCore", "Init.lua"), "utf8"), "local x = 3\n");
  assert.equal(readWipHandoffFile(tmp), null);
  assert.equal(fs.existsSync(path.join(tmp, ".ai-wip")), false);
  assert.equal(git("ls-files", ".ai-wip"), "");

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("Continuous bug & optimization scanner enforces queue backpressure, rotating batch cursor, deduplication & paid-spend guard", async () => {
  const {
    AUTO_AUDIT_MARKER,
    evaluateQueueBackpressure,
    selectRotatingAuditBatch,
    filterAndRankAuditFindings,
    buildAuditIssuePayload,
    computeFindingFingerprint,
  } = await import("./continuous-audit.mjs");
  const { allowPaidEscalationForIssue } = await import("./checkpoint.mjs");

  // 1. Backpressure stops scanning when >= 4 open auto-audit issues exist
  const fourAuditIssues = [1, 2, 3, 4].map((n) => ({
    number: n,
    labels: [{ name: "source:auto-audit" }, { name: "status:ready-for-ai" }],
    body: AUTO_AUDIT_MARKER,
  }));
  assert.equal(evaluateQueueBackpressure(fourAuditIssues).shouldScan, false);
  assert.equal(evaluateQueueBackpressure(fourAuditIssues.slice(0, 2)).shouldScan, true);
  assert.equal(evaluateQueueBackpressure(fourAuditIssues.slice(0, 2)).remainingAuditSlots, 2);

  // 2. Rotating batch cursor advances cleanly across the suite and wraps around
  const fakeFiles = [
    { path: "PluribusCore/A.lua", bytes: 5000 },
    { path: "PluribusEconomy/B.lua", bytes: 5000 },
    { path: "PluribusNavigation/C.lua", bytes: 5000 },
    { path: "PluribusRaid/D.lua", bytes: 5000 },
  ];
  const r1 = selectRotatingAuditBatch(fakeFiles, { cursor: 0, batchSize: 2 });
  assert.deepEqual(r1.selected.map((f) => f.path), ["PluribusCore/A.lua", "PluribusEconomy/B.lua"]);
  assert.equal(r1.nextCursor, 2);
  const r2 = selectRotatingAuditBatch(fakeFiles, { cursor: r1.nextCursor, batchSize: 2 });
  assert.deepEqual(r2.selected.map((f) => f.path), ["PluribusNavigation/C.lua", "PluribusRaid/D.lua"]);
  assert.equal(r2.nextCursor, 0);

  // 3. Filter rejects low confidence, blocked PluribusDB paths, and duplicates against existing issues
  const existingFp = computeFindingFingerprint({
    addon: "PluribusCore",
    file: "PluribusCore/A.lua",
    type: "bug",
    title: "Fix nil crash in A.lua",
  });
  const openIssues = [
    {
      number: 99,
      title: "[Auto-Audit] Fix nil crash in A.lua",
      body: `${AUTO_AUDIT_MARKER}\n<!-- pluribus-auto-audit:fp=${existingFp} -->`,
      labels: [{ name: "source:auto-audit" }],
    },
  ];

  const curated = filterAndRankAuditFindings(
    [
      {
        title: "Fix nil crash in A.lua",
        file: "PluribusCore/A.lua",
        type: "bug",
        priority: "high",
        complexity: 2,
        confidence: 95,
        description: "Duplicate finding that should be filtered out completely.",
        suggestedFix: "Add nil guard.",
      },
      {
        title: "Touch generated DB file",
        file: "PluribusDB/Data/Items.lua",
        type: "bug",
        priority: "critical",
        complexity: 1,
        confidence: 99,
        description: "Blocked path inside PluribusDB should never become an issue.",
        suggestedFix: "None",
      },
      {
        title: "Speculative micro-nit",
        file: "PluribusNavigation/C.lua",
        type: "enhancement",
        priority: "low",
        complexity: 1,
        confidence: 50,
        description: "Low confidence nit below threshold should be dropped.",
        suggestedFix: "None",
      },
      {
        title: "Throttle OnUpdate table allocation in HivePathfinder",
        file: "PluribusNavigation/Modules/HivePathfinder.lua",
        type: "performance",
        priority: "high",
        complexity: 3,
        confidence: 88,
        description: "Per-frame table allocation inside OnUpdate causes GC spikes during travel.",
        suggestedFix: "Reuse module-level scratch table across frames.",
      },
    ],
    { openIssues, minConfidence: 75, maxResults: 2 }
  );

  assert.equal(curated.length, 1);
  assert.equal(curated[0].addon, "PluribusNavigation");
  assert.equal(curated[0].type, "performance");
  const payload = buildAuditIssuePayload(curated[0]);
  assert.ok(payload.labels.includes("source:auto-audit"));
  assert.ok(payload.labels.includes("status:ready-for-ai"));
  assert.ok(payload.labels.includes("addon:PluribusNavigation"));
  assert.ok(payload.body.includes(AUTO_AUDIT_MARKER));

  // 4. Paid Neon spend guard: low/medium auto-audit optimizations stay free-tier only; critical/high bugs & user issues allowed
  assert.equal(
    allowPaidEscalationForIssue({ labels: [{ name: "source:auto-audit" }, { name: "priority:low" }] }),
    false
  );
  assert.equal(
    allowPaidEscalationForIssue({ labels: [{ name: "source:auto-audit" }, { name: "priority:medium" }] }),
    false
  );
  assert.equal(
    allowPaidEscalationForIssue({ labels: [{ name: "source:auto-audit" }, { name: "priority:high" }] }),
    true
  );
  assert.equal(
    allowPaidEscalationForIssue({ labels: [{ name: "type:bug" }, { name: "priority:low" }] }),
    true
  );

  // 5. Router continuous_audit route uses Hydrogen MEDIUM when ample quota, Flash-Lite HIGH when < 35%
  const now = new Date("2026-12-03T18:00:00Z");
  const st = createEmptyBudgetState(now, DEFAULT_MODEL_CATALOG);
  const routePlentiful = selectModelRoute(st, { task: "continuous_audit", now });
  assert.equal(routePlentiful[0].model, "gemini-4-hydrogen");
  st.models["gemini-4-hydrogen"].requestsToday = 200; // 20% left (<35%)
  const routeScarce = selectModelRoute(st, { task: "continuous_audit", now });
  assert.equal(routeScarce[0].model, "gemini-3.1-flash-lite");

  // 6. auditCursor survives Pacific Time midnight rollover
  st.auditCursor = 17;
  const rolled = normalizeBudgetState(st, new Date("2026-12-04T10:00:00Z"), DEFAULT_MODEL_CATALOG);
  assert.equal(rolled.auditCursor, 17);

  // 7. Missing paid key (even with forcePaidNeon=true) and paid quota exhaustion degrade cleanly without failing
  const { decideNextSolvePhase, classifyPaidApiError } = await import("./checkpoint.mjs");
  const { recordPaidQuotaExhausted, isPaidModelExhausted } = await import("./budget.mjs");

  assert.deepEqual(
    decideNextSolvePhase({ completedFreeAttempts: 0, completedPaidAttempts: 0, hasPaidKey: false, forcePaidNeon: true }),
    { phase: "free", attemptNumber: 1, totalInPhase: 3 }
  );
  assert.equal(classifyPaidApiError({ status: 429, message: "RESOURCE_EXHAUSTED: spending cap reached" }), "PAID_QUOTA_EXHAUSTED");
  assert.equal(classifyPaidApiError({ status: 403, message: "PERMISSION_DENIED: billing disabled" }), "PAID_QUOTA_EXHAUSTED");
  assert.equal(classifyPaidApiError({ status: 401, message: "API_KEY_INVALID" }), "PAID_KEY_UNAVAILABLE");

  const stPaid = createEmptyBudgetState(now, DEFAULT_MODEL_CATALOG);
  assert.equal(isPaidModelExhausted(stPaid, "gemini-4-neon"), false);
  recordPaidQuotaExhausted(stPaid, "gemini-4-neon", "429 RESOURCE_EXHAUSTED", now);
  assert.equal(isPaidModelExhausted(stPaid, "gemini-4-neon"), true);
  assert.match(formatBudgetMarkdown(stPaid, now), /Quota Reached \(Paused\)/);
  // Paid exhaustion resets cleanly on next Pacific Time day
  const rolledPaid = normalizeBudgetState(stPaid, new Date("2026-12-04T10:00:00Z"), DEFAULT_MODEL_CATALOG);
  assert.equal(isPaidModelExhausted(rolledPaid, "gemini-4-neon"), false);
});

test("Paid Neon Plan Mode builds compliant gemini-decision-1 requests, interprets approval/rejection, and tracks decision usage", async () => {
  const {
    DEFAULT_DECISION_MODEL,
    normalizeDecisionModelId,
    buildPlanDecisionRequest,
    interpretPlanDecisions,
    evaluateWithDecisionModel,
  } = await import("./decisions.mjs");

  assert.equal(DEFAULT_DECISION_MODEL, "gemini-decision-1");
  assert.equal(normalizeDecisionModelId("models/gemini-decision-1"), "gemini-decision-1");
  assert.equal(normalizeDecisionModelId("gemini-decision-1"), "gemini-decision-1");

  const sampleIssue = {
    number: 3,
    title: "Raid marker bar triggers ADDON_ACTION_FORBIDDEN in combat",
    body: "Clicking a marker icon calls SetRaidTarget directly and triggers Blizzard taint error.",
    labels: [{ name: "type:bug" }, { name: "priority:high" }, { name: "addon:PluribusRaid" }],
  };
  const samplePlan = {
    rootCause: "SetRaidTarget is protected in combat when invoked from a plain Button OnClick handler.",
    targetFiles: ["PluribusRaid/Modules/HiveRaidTools.lua"],
    approachOptions: [
      {
        id: "secure_macro_buttons",
        summary: "Use SecureActionButtonTemplate with macrotext1='/tm N' and shift-macrotext1='/tm [@mouseover,exists] N'.",
        tradeoffs: "Zero taint and works in combat.",
        riskLevel: "low",
      },
      {
        id: "block_in_combat",
        summary: "Guard SetRaidTarget with InCombatLockdown() and disable marking in combat.",
        tradeoffs: "Simple, but raid leaders cannot mark mid-fight.",
        riskLevel: "medium",
      },
    ],
    clarifyingQuestions: [
      {
        id: "mouseover_support",
        question: "How should Shift+Left-Click behave on raid marker buttons?",
        options: [
          { id: "shift_mouseover", label: "Shift-click mouseover", description: "Mark @mouseover when Shift is held" },
          { id: "target_only", label: "Target only", description: "Always mark current target only" },
        ],
      },
    ],
    steps: ["Create buttons with SecureActionButtonTemplate", "Set type='macro' and macrotext attributes"],
    recommendedChannel: "beta",
    recommendedBump: "patch",
    cannotSolveReason: "",
  };

  const { request, meta } = buildPlanDecisionRequest({
    issue: sampleIssue,
    plan: samplePlan,
    model: "models/gemini-decision-1",
  });

  // Strict Decisions API request shape: bare model ID, snake_case input blocks, valid keys, zero unsupported params
  assert.equal(request.model, "gemini-decision-1");
  assert.ok(Array.isArray(request.input) && request.input.length >= 4);
  assert.equal(request.input[0].type, "text");
  assert.equal(request.stream, undefined);
  assert.equal(request.tools, undefined);
  assert.equal(request.thinking_level, undefined);
  for (const key of Object.keys(request.questions)) {
    assert.match(key, /^[A-Za-z0-9_-]{1,64}$/);
  }
  assert.equal(request.questions.plan_ready.type, "noul");
  assert.equal(request.questions.risk_score.type, "score");
  assert.equal(request.questions.release_channel.type, "choice");
  assert.equal(request.questions.selected_approach.type, "choice");
  assert.equal(request.questions.q_1.type, "choice");

  // Approved plan decision interpretation
  const approvedRes = {
    answers: {
      plan_ready: { type: "noul", noul: 0.94, confidence: 0.9 },
      risk_score: { type: "score", score: 0.8, confidence: 0.85 },
      release_channel: { type: "choice", choice: "beta", confidence: 0.82 },
      selected_approach: { type: "choice", choice: "secure_macro_buttons", confidence: 0.91 },
      q_1: { type: "choice", choice: "shift_mouseover", confidence: 0.88 },
    },
    usage: { total_input_tokens: 420, total_output_tokens: 0, total_tokens: 420 },
  };
  const okOutcome = interpretPlanDecisions(approvedRes, meta);
  assert.equal(okOutcome.approved, true);
  assert.equal(okOutcome.shouldExecute, true);
  assert.equal(okOutcome.needsCaution, false);
  assert.equal(okOutcome.selectedApproachId, "secure_macro_buttons");
  assert.equal(okOutcome.releaseChannel, "beta");
  assert.equal(okOutcome.resolvedQuestions.length, 1);
  assert.equal(okOutcome.resolvedQuestions[0].selectedOption, "shift_mouseover");
  assert.match(okOutcome.executionDirective, /secure_macro_buttons/);
  assert.match(okOutcome.executionDirective, /shift_mouseover/);

  // Low readiness or high risk must NEVER block paid Neon execution — stay advisory, demote to alpha, and add hardening guidance
  const cautiousOutcome = interpretPlanDecisions(
    {
      answers: {
        plan_ready: { type: "noul", noul: 0.35, confidence: 0.8 },
        risk_score: { type: "score", score: 2.9, confidence: 0.85 },
        release_channel: { type: "choice", choice: "release", confidence: 0.9 },
        selected_approach: { type: "choice", choice: "secure_macro_buttons", confidence: 0.85 },
      },
    },
    meta
  );
  assert.equal(cautiousOutcome.approved, false);
  assert.equal(cautiousOutcome.shouldExecute, true);
  assert.equal(cautiousOutcome.needsCaution, true);
  assert.equal(cautiousOutcome.releaseChannel, "alpha");
  assert.match(cautiousOutcome.rejectionReason, /below threshold/);
  assert.match(cautiousOutcome.rejectionReason, /above max allowed/);
  assert.match(cautiousOutcome.executionDirective, /PROCEED WITH EXTRA SAFETY HARDENING/);
  assert.match(cautiousOutcome.executionDirective, /secure_macro_buttons/);

  // Missing answers must throw (never fabricate fallback answers)
  assert.throws(() => interpretPlanDecisions({ prompt_feedback: { block_reason: "SAFETY" } }, meta), /returned no answers/);

  // evaluateWithDecisionModel invokes decisions.create with bare model ID & records usage in paidModels
  const now = new Date("2026-12-03T18:00:00Z");
  const st = createEmptyBudgetState(now, DEFAULT_MODEL_CATALOG);
  let capturedArgs = null;
  const mockDecisionsAi = {
    decisions: {
      create: async (args) => {
        capturedArgs = args;
        return approvedRes;
      },
    },
  };
  const evalRes = await evaluateWithDecisionModel({
    decisionsAi: mockDecisionsAi,
    budgetState: st,
    model: "models/gemini-decision-1",
    input: request.input,
    questions: request.questions,
  });
  assert.equal(capturedArgs.model, "gemini-decision-1");
  assert.equal(evalRes.model, "gemini-decision-1");
  assert.equal(st.paidModels["gemini-decision-1"].requestsToday, 1);
  assert.equal(st.paidModels["gemini-decision-1"].totalTokensToday, 420);

  // Quota error classification on Decisions API
  const quotaDecisionsAi = {
    decisions: {
      create: async () => {
        const e = new Error("429 RESOURCE_EXHAUSTED: spending cap reached");
        e.status = 429;
        throw e;
      },
    },
  };
  await assert.rejects(
    () =>
      evaluateWithDecisionModel({
        decisionsAi: quotaDecisionsAi,
        budgetState: st,
        model: "gemini-decision-1",
        input: request.input,
        questions: request.questions,
      }),
    (err) => err.code === "PAID_QUOTA_EXHAUSTED"
  );
  assert.equal(st.paidModels["gemini-decision-1"].dailyExhausted, true);
});

test("Free-tier fast-draft and stronger-model review routes save scarce Hydrogen tokens", () => {
  const now = new Date("2026-12-02T18:00:00Z");
  const st = createEmptyBudgetState(now, DEFAULT_MODEL_CATALOG);

  // 1. Fast draft uses high-quota Flash-Lite with MINIMAL thinking (no heavy thinking tokens)
  const draftRoute = selectModelRoute(st, { task: "solve_draft", priority: "high", complexity: 3, attempt: 1, now });
  assert.equal(draftRoute[0].model, "gemini-3.1-flash-lite");
  assert.equal(draftRoute[0].thinkingLevel, THINKING_LEVELS.MINIMAL);
  assert.equal(draftRoute[1].model, "gemini-4-hydrogen");
  assert.equal(draftRoute[1].thinkingLevel, THINKING_LEVELS.LOW);

  // 2. Standard review uses Hydrogen MEDIUM to review compact diff + touched files
  const stdReview = selectModelRoute(st, { task: "solve_review", priority: "medium", complexity: 2, attempt: 1, now });
  assert.equal(stdReview[0].model, "gemini-4-hydrogen");
  assert.equal(stdReview[0].thinkingLevel, THINKING_LEVELS.MEDIUM);

  // 3. Critical/complex review escalates to Hydrogen HIGH
  const deepReview = selectModelRoute(st, { task: "solve_review", priority: "critical", complexity: 4, attempt: 1, now });
  assert.equal(deepReview[0].model, "gemini-4-hydrogen");
  assert.equal(deepReview[0].thinkingLevel, THINKING_LEVELS.HIGH);

  // 4. When Hydrogen quota is critically low (<15%), simple draft review stays on Flash-Lite HIGH to protect last Hydrogen tokens
  st.models["gemini-4-hydrogen"].requestsToday = 225; // 10% left
  const scarceReview = selectModelRoute(st, { task: "solve_review", priority: "medium", complexity: 2, attempt: 1, now });
  assert.equal(scarceReview[0].model, "gemini-3.1-flash-lite");
  assert.equal(scarceReview[0].thinkingLevel, THINKING_LEVELS.HIGH);
});

test("Model JSON parser handles fenced JSON, tags truncated/unterminated JSON as INVALID_MODEL_JSON, and caps output tokens per task", async () => {
  const { parseModelJson, getMaxOutputTokensForTask } = await import("./checkpoint.mjs");

  assert.equal(getMaxOutputTokensForTask("file_locate"), 8192);
  assert.equal(getMaxOutputTokensForTask("solve_draft"), 16384);
  assert.equal(getMaxOutputTokensForTask("solve"), 32768);

  assert.deepEqual(parseModelJson('{"edits":[]}'), { edits: [] });
  assert.deepEqual(parseModelJson("```json\n{\"summary\":\"ok\",\"edits\":[]}\n```"), {
    summary: "ok",
    edits: [],
  });

  // Simulated Flash-Lite MAX_TOKENS unterminated string truncation
  assert.throws(
    () => parseModelJson('{"summary":"runaway","edits":[{"replace":"' + "a".repeat(2000), { finishReason: "MAX_TOKENS" }),
    (err) => err instanceof SyntaxError && err.code === "INVALID_MODEL_JSON" && /MAX_TOKENS/.test(err.message)
  );
  assert.throws(
    () => parseModelJson("   "),
    (err) => err instanceof SyntaxError && err.code === "INVALID_MODEL_JSON"
  );
});

test("Zero-token SHA-256 code index & persistent memory skip file_locate, slice large files, remember fixes, and skip unchanged audit files", async () => {
  const {
    buildOrUpdateCodeIndex,
    buildTargetedFilesContext,
    createEmptyMemoryState,
    filterUnauditedOrChangedFiles,
    formatMemoryIndexMarkdown,
    loadCodeIndex,
    loadMemoryState,
    markFilesAudited,
    queryCodeIndex,
    recordMemorySavings,
    recordSolvedIssueMemory,
    retrieveRelevantMemory,
    saveCodeIndex,
    saveMemoryState,
  } = await import("./memory-index.mjs");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pluribus-mem-idx-"));
  fs.mkdirSync(path.join(tmp, "PluribusCore"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "PluribusHealer", "Modules"), { recursive: true });

  // Create a realistic large (>15KB) Lua module with multiple functions
  const filler = Array.from({ length: 140 }, (_, i) => `\tlocal pad_${i} = ${i} -- padding line for size threshold`).join("\n");
  const bigLua = [
    "-- PluribusCore CompatibilityMatrix namespace isolation checker",
    "PluribusCompat = PluribusCompat or {}",
    "function PluribusCompat:Init()",
    "\tlocal ready = true",
    "\treturn ready",
    "end",
    "",
    "function PluribusCompat:BigUnrelatedHelper()",
    filler,
    "\treturn true",
    "end",
    "",
    "function PluribusCompat:CheckNamespaceIsolation()",
    "\tlocal conflicts = {}",
    "\treturn conflicts",
    "end",
    "",
  ].join("\n");

  const smallLua = [
    "-- HiveHealBot unit range checks",
    "function HiveHealBot:IsUnitInHealRange(unit)",
    "\tif InCombatLockdown and InCombatLockdown() then return true end",
    "\treturn false",
    "end",
    "",
  ].join("\n");

  fs.writeFileSync(path.join(tmp, "PluribusCore", "CompatibilityMatrix.lua"), bigLua, "utf8");
  fs.writeFileSync(path.join(tmp, "PluribusHealer", "Modules", "HiveHealBot.lua"), smallLua, "utf8");

  // 1. Initial index build parses all files; second build reuses 100% via SHA-256!
  const b1 = buildOrUpdateCodeIndex(tmp);
  assert.equal(b1.stats.totalFiles, 2);
  assert.equal(b1.stats.reindexed, 2);
  assert.equal(b1.stats.reused, 0);

  const b2 = buildOrUpdateCodeIndex(tmp, b1.index);
  assert.equal(b2.stats.reused, 2);
  assert.equal(b2.stats.reindexed, 0);

  // Round-trip save/load for code-index.json
  const idxPath = path.join(tmp, ".ai-state", "code-index.json");
  saveCodeIndex(idxPath, b2.index);
  const reloadedIdx = loadCodeIndex(idxPath);
  assert.equal(Object.keys(reloadedIdx.files).length, 2);

  // 2. Zero-token queryCodeIndex matches Issue #5 deterministically & skips file_locate!
  const q = queryCodeIndex(reloadedIdx, {
    title: "[Auto-Audit] CompatibilityMatrix namespace isolation check triggers false positives",
    body: "CheckNamespaceIsolation in PluribusCore/CompatibilityMatrix.lua flags suite globals.",
    addons: ["PluribusCore"],
  });
  assert.equal(q.canSkipFileLocate, true);
  assert.equal(q.confidence, "high");
  assert.equal(q.topFiles[0].path, "PluribusCore/CompatibilityMatrix.lua");

  // 3. Targeted context slicing shrinks large files while keeping the target function verbatim
  const ctx = buildTargetedFilesContext(tmp, ["PluribusCore/CompatibilityMatrix.lua"], {
    index: reloadedIdx,
    queryText: "CheckNamespaceIsolation false positives",
    fullFileThreshold: 4000,
    maxTotalChars: 20_000,
  });
  assert.equal(ctx.slicedFilesCount, 1);
  assert.ok(ctx.savedChars > 1000, "Expected significant char savings on large file");
  assert.ok(ctx.estimatedTokensSaved > 250);
  assert.match(ctx.text, /function PluribusCompat:CheckNamespaceIsolation\(\)/);

  // 4. Persistent memory records solved issues, retrieves relevant lessons, and filters unchanged audited files
  const now = new Date("2026-12-04T12:00:00Z");
  const mem = createEmptyMemoryState(now);
  recordSolvedIssueMemory(
    mem,
    {
      issueNumber: 5,
      title: "CompatibilityMatrix namespace isolation false positives",
      summary: "Whitelist all 11 Pluribus suite globals and frame prefixes in CheckNamespaceIsolation.",
      changedFiles: ["PluribusCore/CompatibilityMatrix.lua", "PluribusCore/PluribusCore.toc"],
      addons: ["PluribusCore"],
      symbols: ["CheckNamespaceIsolation"],
    },
    now
  );
  recordMemorySavings(mem, { skippedFileLocate: true, tokensSaved: 3500 });

  const memPath = path.join(tmp, ".ai-state", "memory.json");
  saveMemoryState(memPath, mem, now);
  const reloadedMem = loadMemoryState(memPath, now);
  const retrieved = retrieveRelevantMemory(reloadedMem, {
    addons: ["PluribusCore"],
    files: ["PluribusCore/CompatibilityMatrix.lua"],
    queryText: "CheckNamespaceIsolation",
  });
  assert.ok(retrieved.lessons.some((l) => l.issueNumber === 5));
  assert.match(retrieved.markdown, /\[Issue #5\]/);

  const fileList = Object.entries(reloadedIdx.files).map(([p, meta]) => ({ path: p, bytes: meta.bytes, hash: meta.hash }));
  markFilesAudited(reloadedMem, [{ path: "PluribusCore/CompatibilityMatrix.lua", hash: reloadedIdx.files["PluribusCore/CompatibilityMatrix.lua"].hash }], now);
  const filt1 = filterUnauditedOrChangedFiles(fileList, { index: reloadedIdx, memory: reloadedMem, now });
  assert.equal(filt1.skipped.length, 1);
  assert.equal(filt1.skipped[0].path, "PluribusCore/CompatibilityMatrix.lua");
  assert.equal(filt1.due.length, 1);
  assert.equal(filt1.due[0].path, "PluribusHealer/Modules/HiveHealBot.lua");

  // Modifying the file changes its SHA-256 hash -> immediately becomes due for audit again!
  fs.appendFileSync(path.join(tmp, "PluribusCore", "CompatibilityMatrix.lua"), "\n-- changed\n", "utf8");
  const b3 = buildOrUpdateCodeIndex(tmp, reloadedIdx, now);
  assert.equal(b3.stats.reindexed, 1);
  assert.equal(b3.stats.reused, 1);
  const filt2 = filterUnauditedOrChangedFiles(
    Object.entries(b3.index.files).map(([p, meta]) => ({ path: p, bytes: meta.bytes })),
    { index: b3.index, memory: reloadedMem, now }
  );
  assert.equal(filt2.due.length, 2);
  assert.match(formatMemoryIndexMarkdown(b3.index, reloadedMem, { tokensSaved: 3500, skippedFileLocate: true }), /Zero-Token Optimization/);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("Patcher handles unambiguous tab-vs-space indentation mismatch while rejecting ambiguous multi-matches", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pluribus-patch-indent-"));
  fs.mkdirSync(path.join(tmp, "PluribusCore"), { recursive: true });
  const targetRel = "PluribusCore/CompatibilityMatrix.lua";
  const targetAbs = path.join(tmp, targetRel);

  // File uses tabs, model emits 4-space indentation
  fs.writeFileSync(
    targetAbs,
    [
      "local function check()",
      "\tif not seen then",
      "\t\treturn true",
      "\tend",
      "end",
      "",
    ].join("\n"),
    "utf8"
  );

  const okRes = applyEditsAtomically(tmp, [
    {
      path: targetRel,
      mode: "replace",
      search: "    if not seen then\n        return true\n    end",
      replace: "\tif not seen and ok then\n\t\treturn true\n\tend",
    },
  ]);
  assert.equal(okRes.ok, true);
  assert.match(fs.readFileSync(targetAbs, "utf8"), /if not seen and ok then/);

  // Duplicate tabbed blocks with space-indented search must be rejected as ambiguous by flexible matcher
  fs.writeFileSync(
    targetAbs,
    "local function a()\n\treturn 1\nend\nlocal function b()\n\treturn 1\nend\n",
    "utf8"
  );
  const ambRes = applyEditsAtomically(tmp, [
    {
      path: targetRel,
      mode: "replace",
      search: "    return 1",
      replace: "\treturn 2",
    },
  ]);
  assert.equal(ambRes.ok, false);
  assert.match(ambRes.errors[0], /matched multiple locations \(whitespace-normalized\)/);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("Transient 503 UNAVAILABLE / high-demand classifier catches live Gemini demand spikes cleanly", async () => {
  const { isTransientUnavailableError } = await import("./checkpoint.mjs");

  const exactLogErr = new Error(
    '{"error":{"code":503,"message":"This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.","status":"UNAVAILABLE"}}'
  );
  exactLogErr.status = 503;

  assert.equal(isTransientUnavailableError(exactLogErr), true);
  assert.equal(isTransientUnavailableError({ code: "TRANSIENT_API_UNAVAILABLE", message: "boom" }), true);
  assert.equal(isTransientUnavailableError(new Error("Model overloaded temporarily")), true);
  assert.equal(isTransientUnavailableError(new Error("SyntaxError: unexpected token")), false);
  assert.equal(isTransientUnavailableError({ status: 400, message: "INVALID_ARGUMENT" }), false);
});

test("Patcher handles empty no-op edits, safe full-content fallback, append mode, and actionable empty-search errors", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pluribus-patch-empty-"));
  fs.mkdirSync(path.join(tmp, "PluribusCore", "Core"), { recursive: true });
  const targetRel = "PluribusCore/Core/CharacterManager.lua";
  const targetAbs = path.join(tmp, targetRel);
  const original = "-- CharacterManager\n" + "local pad = 1\n".repeat(30) + "local tag = 'old'\nreturn tag\n";
  fs.writeFileSync(targetAbs, original, "utf8");

  // 1. Valid Edit #1 + empty no-op placeholder Edit #2 succeeds cleanly instead of failing the whole patch
  const noopRes = applyEditsAtomically(tmp, [
    { path: targetRel, mode: "replace", search: "local tag = 'old'", replace: "local tag = 'new'" },
    { path: targetRel, mode: "replace", search: "", replace: "" },
  ]);
  assert.equal(noopRes.ok, true);
  assert.deepEqual(noopRes.changedFiles, [targetRel]);
  assert.match(fs.readFileSync(targetAbs, "utf8"), /local tag = 'new'/);

  // 2. All-empty no-op edits still fail cleanly
  const allNoopRes = applyEditsAtomically(tmp, [{ path: targetRel, mode: "replace", search: "", replace: "" }]);
  assert.equal(allNoopRes.ok, false);
  assert.match(allNoopRes.errors[0], /No effective edits/);

  // 3. Empty search with non-empty replace rolls back atomically and gives actionable anchor guidance
  const emptySearchRes = applyEditsAtomically(tmp, [
    { path: targetRel, mode: "replace", search: "local tag = 'new'", replace: "local tag = 'temp'" },
    { path: targetRel, mode: "replace", search: "", replace: "local extra = true" },
  ]);
  assert.equal(emptySearchRes.ok, false);
  assert.match(emptySearchRes.errors[0], /search block is empty/);
  assert.match(emptySearchRes.errors[0], /copy 2-5 existing verbatim lines/);
  assert.match(fs.readFileSync(targetAbs, "utf8"), /local tag = 'new'/);

  // 4. Empty search with suspiciously short `content` on a large file is rejected (prevents accidental truncation)
  const shortContentRes = applyEditsAtomically(tmp, [
    { path: targetRel, mode: "replace", search: "", replace: "", content: "local short = 1\n" },
  ]);
  assert.equal(shortContentRes.ok, false);
  assert.match(shortContentRes.errors[0], /partial snippet/);

  // 5. Append mode cleanly appends code to EOF
  const appendRes = applyEditsAtomically(tmp, [
    { path: targetRel, mode: "append", replace: "local appended = true" },
  ]);
  assert.equal(appendRes.ok, true);
  assert.match(fs.readFileSync(targetAbs, "utf8"), /local appended = true/);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("Context builder pins forceFullFiles without starving late files, and patcher strips slice markers & gives line hints", async () => {
  const { buildOrUpdateCodeIndex, buildTargetedFilesContext } = await import("./memory-index.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pluribus-ctx-pin-"));
  fs.mkdirSync(path.join(tmp, "PluribusCore"), { recursive: true });

  const hugeFiller = Array.from({ length: 450 }, (_, i) => `\tlocal huge_${i} = ${i} -- filler`).join("\n");
  const bigFile = `function BigMod:A()\n${hugeFiller}\nend\nfunction BigMod:B()\n\treturn 2\nend\n`;
  const lateFile = `-- CompatibilityMatrix\nfunction Compat:Init()\n\treturn true\nend\nfunction Compat:CheckNamespaceIsolation()\n\tlocal sentinel = "END_MARKER_VISIBLE"\n\treturn sentinel\nend\n`;

  fs.writeFileSync(path.join(tmp, "PluribusCore", "BigA.lua"), bigFile, "utf8");
  fs.writeFileSync(path.join(tmp, "PluribusCore", "BigB.lua"), bigFile, "utf8");
  fs.writeFileSync(path.join(tmp, "PluribusCore", "CompatibilityMatrix.lua"), lateFile, "utf8");

  const { index } = buildOrUpdateCodeIndex(tmp);
  const ctx = buildTargetedFilesContext(
    tmp,
    ["PluribusCore/BigA.lua", "PluribusCore/BigB.lua", "PluribusCore/CompatibilityMatrix.lua"],
    {
      index,
      queryText: "CompatibilityMatrix CheckNamespaceIsolation",
      maxTotalChars: 24_000,
      fullFileThreshold: 4_000,
      forceFullFiles: ["PluribusCore/CompatibilityMatrix.lua"],
    }
  );
  // Pinned file must come FIRST and be rendered in FULL verbatim with line numbers
  const idxCompat = ctx.text.indexOf("=== FILE: PluribusCore/CompatibilityMatrix.lua (FULL");
  const idxBigA = ctx.text.indexOf("=== FILE: PluribusCore/BigA.lua");
  assert.ok(idxCompat >= 0 && idxCompat < idxBigA, "Pinned file must appear first in FULL");
  assert.match(ctx.text, /5\| function Compat:CheckNamespaceIsolation\(\)/);
  assert.match(ctx.text, /END_MARKER_VISIBLE/);

  // Patcher strips accidental synthetic `-- [VERBATIM LINES ...]` markers and trims outer newlines
  const stripRes = applyEditsAtomically(tmp, [
    {
      path: "PluribusCore/CompatibilityMatrix.lua",
      mode: "replace",
      search: "\n-- [VERBATIM LINES 5-8 of 8] --\nfunction Compat:CheckNamespaceIsolation()\n    local sentinel = \"END_MARKER_VISIBLE\"\n",
      replace: "function Compat:CheckNamespaceIsolation()\n\tlocal sentinel = \"PATCHED_OK\"",
    },
  ]);
  assert.equal(stripRes.ok, true);
  assert.match(fs.readFileSync(path.join(tmp, "PluribusCore", "CompatibilityMatrix.lua"), "utf8"), /PATCHED_OK/);

  // Patcher provides line-number hint when line 1 matches but later lines differ
  const hintRes = applyEditsAtomically(tmp, [
    {
      path: "PluribusCore/CompatibilityMatrix.lua",
      mode: "replace",
      search: "function Compat:CheckNamespaceIsolation()\n\tlocal wrong = 999",
      replace: "function Compat:CheckNamespaceIsolation()\n\tlocal fixed = 1",
    },
  ]);
  assert.equal(hintRes.ok, false);
  assert.match(hintRes.errors[0], /Hint: search line 1 matched near L5/);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("Context slicer finds deep-in-file body identifiers & line ranges with priority-first budget, and loads full files in paid mode", async () => {
  const { buildOrUpdateCodeIndex, buildTargetedFilesContext } = await import("./memory-index.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pluribus-deep-slice-"));
  fs.mkdirSync(path.join(tmp, "PluribusRaid", "Modules"), { recursive: true });

  // Build a ~55KB file with many top functions and the real bug buried at lines 1050+
  const topBlocks = Array.from({ length: 12 }, (_, idx) => {
    const body = Array.from({ length: 80 }, (__, j) => `\tlocal noise_${idx}_${j} = ${j}`).join("\n");
    return `function HiveRaid:TopHelper${idx}()\n${body}\n\treturn ${idx}\nend\n`;
  }).join("\n");
  const deepBugBlock = [
    "function HiveRaid:CreateMarkerBar()",
    "\tlocal worldPinButtons = {}",
    "\t-- protected call deep in file",
    "\tlocal markerMacro = '/tm 8'",
    "\treturn worldPinButtons, markerMacro",
    "end",
    "",
  ].join("\n");

  const rel = "PluribusRaid/Modules/HiveRaidTools.lua";
  fs.writeFileSync(path.join(tmp, rel), `${topBlocks}\n${deepBugBlock}`, "utf8");
  const { index } = buildOrUpdateCodeIndex(tmp);

  // Even when query mentions ONLY an identifier inside the function body (not the function name!),
  // and budget is tight, priority-first slicing MUST include the deep function verbatim!
  const sliced = buildTargetedFilesContext(tmp, [rel], {
    index,
    queryText: "Fix combat lockdown hazard on worldPinButtons in HiveRaidTools.lua",
    maxTotalChars: 22_000,
    fullFileThreshold: 14_000,
  });
  assert.equal(sliced.slicedFilesCount, 1);
  assert.match(sliced.text, /function HiveRaid:CreateMarkerBar\(\)/);
  assert.match(sliced.text, /local worldPinButtons = \{\}/);

  // Real repo check: paid thresholds (fullFileThreshold=90_000, maxTotalChars=280_000) MUST render both
  // HiveRaidTools.lua and HiveHealBot.lua 100% verbatim in FULL (zero slicing!)
  const realIdx = buildOrUpdateCodeIndex(REPO_ROOT).index;
  const paidCtx = buildTargetedFilesContext(
    REPO_ROOT,
    ["PluribusRaid/Modules/HiveRaidTools.lua", "PluribusHealer/Modules/HiveHealBot.lua"],
    {
      index: realIdx,
      queryText: "CreateMarkerBar UpdateAllTilesVisuals",
      maxTotalChars: 280_000,
      fullFileThreshold: 90_000,
      forceFullFiles: ["PluribusRaid/Modules/HiveRaidTools.lua", "PluribusHealer/Modules/HiveHealBot.lua"],
    }
  );
  assert.equal(paidCtx.slicedFilesCount, 0);
  assert.match(paidCtx.text, /=== FILE: PluribusRaid\/Modules\/HiveRaidTools\.lua \(FULL/);
  assert.match(paidCtx.text, /=== FILE: PluribusHealer\/Modules\/HiveHealBot\.lua \(FULL/);
  assert.match(paidCtx.text, /CreateMarkerBar/);
  assert.match(paidCtx.text, /UpdateAllTilesVisuals/);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("Patcher replace_lines applies multi-hunk edits bottom-up, strips accidental line prefixes, rejects overlaps, and bookend-matches minor mid-block drift", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pluribus-replace-lines-"));
  fs.mkdirSync(path.join(tmp, "PluribusCore"), { recursive: true });
  const rel = "PluribusCore/CompatibilityMatrix.lua";
  const abs = path.join(tmp, rel);

  const initial = [
    "-- line 1 header",
    "local CompatibilityMatrix = {",
    "\tallowedGlobals = {",
    "\t\tPluribusHiveTooltips = true,",
    "\t\tPluribusEntityTips = true,",
    "\t},",
    "\t",
    "\tnamespaceMap = {}, -- comments",
    "\teventMap = {},",
    "\ttestResults = {},",
    "}",
    "return CompatibilityMatrix",
    "",
  ].join("\n");
  fs.writeFileSync(abs, initial, "utf8");

  // 1. Multi-hunk replace_lines on same file (top hunk expands by 2 lines; bottom hunk still uses ORIGINAL line numbers!)
  // Also tests accidental `N| ` prefix stripping on `replace`!
  const multiRes = applyEditsAtomically(tmp, [
    {
      path: rel,
      mode: "replace_lines",
      startLine: 4,
      endLine: 5,
      replace: "4| \t\tPluribusHiveTooltips = true,\n5| \t\tPluribusEntityTips = true,\n6| \t\tPluribusExtraOne = true,\n7| \t\tPluribusExtraTwo = true,",
    },
    {
      path: rel,
      mode: "replace_lines",
      startLine: 9,
      endLine: 10,
      replace: "\teventMap = { updated = true },\n\ttestResults = { ok = true },",
    },
  ]);
  assert.equal(multiRes.ok, true, `Expected multi-hunk replace_lines to succeed: ${multiRes.errors.join("; ")}`);
  const afterMulti = fs.readFileSync(abs, "utf8");
  assert.match(afterMulti, /PluribusExtraOne = true,/);
  assert.match(afterMulti, /eventMap = \{ updated = true \},/);
  assert.doesNotMatch(afterMulti, /^\d+\|/m, "Accidental line-number prefixes must be stripped");

  // 2. Overlapping replace_lines ranges on the same file must be rejected atomically
  const overlapRes = applyEditsAtomically(tmp, [
    { path: rel, mode: "replace_lines", startLine: 2, endLine: 5, replace: "-- a" },
    { path: rel, mode: "replace_lines", startLine: 5, endLine: 7, replace: "-- b" },
  ]);
  assert.equal(overlapRes.ok, false);
  assert.match(overlapRes.errors[0], /overlapping replace_lines/);

  // 3. Bookend fallback rescues search/replace when a middle blank/comment line differs in a 4+ line block
  const bookendRes = applyEditsAtomically(tmp, [
    {
      path: rel,
      mode: "replace",
      search: [
        "\t\tPluribusExtraOne = true,",
        "\t\tPluribusExtraTwo = true,",
        "\t},",
        "\tnamespaceMap = {}, -- slightly edited comment",
        "\teventMap = { updated = true },",
        "\ttestResults = { ok = true },",
      ].join("\n"),
      replace: [
        "\t\tPluribusExtraOne = true,",
        "\t\tPluribusExtraTwo = true,",
        "\t},",
        "\tnamespaceMap = { rescued = true },",
        "\teventMap = { updated = true },",
        "\ttestResults = { ok = true },",
      ].join("\n"),
    },
  ]);
  assert.equal(bookendRes.ok, true, `Expected bookend match to succeed: ${bookendRes.errors.join("; ")}`);
  assert.match(fs.readFileSync(abs, "utf8"), /namespaceMap = \{ rescued = true \},/);

  // 4. Single-line replace_lines without endLine, pure 0-line insert (endLine = startLine - 1),
  //    replace_lines line deletion (replace: "" with valid startLine..endLine),
  //    replace_lines fallback to `search` when startLine/endLine omitted, and empty replace_lines no-op skip
  const flexLineRes = applyEditsAtomically(tmp, [
    { path: rel, mode: "replace_lines", startLine: 1, replace: "-- line 1 updated" },
    { path: rel, mode: "replace_lines", startLine: 2, endLine: 1, replace: "-- inserted before line 2" },
    { path: rel, mode: "replace_lines", search: "return CompatibilityMatrix", replace: "return CompatibilityMatrix -- ok" },
    { path: rel, mode: "replace_lines", search: "", replace: "" },
  ]);
  assert.equal(flexLineRes.ok, true, `Expected flexible replace_lines to succeed: ${flexLineRes.errors.join("; ")}`);
  const finalTxt = fs.readFileSync(abs, "utf8");
  assert.match(finalTxt, /^-- line 1 updated\n-- inserted before line 2\nlocal CompatibilityMatrix = \{/);
  assert.match(finalTxt, /return CompatibilityMatrix -- ok/);

  // 5. Pure line deletion via replace_lines with replace="" MUST apply (never skipped as no-op)
  const deleteRes = applyEditsAtomically(tmp, [
    { path: rel, mode: "replace_lines", startLine: 2, endLine: 2, replace: "" },
  ]);
  assert.equal(deleteRes.ok, true, `Expected replace_lines deletion to succeed: ${deleteRes.errors.join("; ")}`);
  const afterDelete = fs.readFileSync(abs, "utf8");
  assert.doesNotMatch(afterDelete, /-- inserted before line 2/);
  assert.match(afterDelete, /^-- line 1 updated\nlocal CompatibilityMatrix = \{/);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("buildTargetedFilesContext accounts for line-number overhead so numbered output stays within maxTotalChars", async () => {
  const { buildOrUpdateCodeIndex, buildTargetedFilesContext } = await import("./memory-index.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pluribus-ctx-budget-"));
  fs.mkdirSync(path.join(tmp, "PluribusCore"), { recursive: true });
  // Create two 40KB files with short lines (high line-number prefix ratio!)
  const shortLineBody = Array.from({ length: 1800 }, (_, i) => `local v${i} = ${i}`).join("\n") + "\n";
  fs.writeFileSync(path.join(tmp, "PluribusCore/BigA.lua"), shortLineBody, "utf8");
  fs.writeFileSync(path.join(tmp, "PluribusCore/BigB.lua"), shortLineBody, "utf8");

  const { index } = buildOrUpdateCodeIndex(tmp, null);
  const ctx = buildTargetedFilesContext(tmp, ["PluribusCore/BigA.lua", "PluribusCore/BigB.lua"], {
    index,
    queryText: "BigA BigB",
    maxTotalChars: 24_000,
    fullFileThreshold: 50_000,
    forceFullFiles: ["PluribusCore/BigA.lua"],
    includeLineNumbers: true,
  });

  assert.ok(
    ctx.text.length <= 28_000,
    `Expected numbered context (${ctx.text.length} chars) to stay close to maxTotalChars=24000`
  );
  assert.ok(ctx.usedChars >= ctx.text.length - 10, "usedChars must accurately reflect rendered numbered output length");

  fs.rmSync(tmp, { recursive: true, force: true });
});





