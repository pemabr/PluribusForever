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

