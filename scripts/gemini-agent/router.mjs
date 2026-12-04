import { getRemainingBudget, getHoursUntilPacificMidnight, DEFAULT_MODEL_CATALOG } from "./budget.mjs";

/**
 * Valid uppercase ThinkingLevel strings matching `@google/genai` ThinkingLevel enum.
 * Note: Gemini 4 models do NOT support MINIMAL; only gemini-3.1-flash-lite supports MINIMAL.
 */
export const THINKING_LEVELS = {
  MINIMAL: "MINIMAL",
  LOW: "LOW",
  MEDIUM: "MEDIUM",
  HIGH: "HIGH",
  XHIGH: "XHIGH",
};

/**
 * Task-aware Free-Tier Model Router.
 *
 * Strategy:
 * 1. Never waste scarce Tier 2/3 tokens on simple classification, labeling, file lookup, or changelogs.
 * 2. Route standard Lua bug fixes & small enhancements to balanced Tier 2 (`gemini-4-hydrogen` MEDIUM),
 *    or downgrade low-priority simple work to Tier 1 (`gemini-3.1-flash-lite`) when Tier 2 budget < 25%.
 * 3. Reserve high reasoning depth (`HIGH` / `XHIGH` or custom deep model) strictly for:
 *    - complexity >= 4 (multi-file / NavMesh / combat lockdown / architecture)
 *    - priority === "critical"
 *    - retry attempts (attempt >= 2) after a previous patch failed validation!
 * 4. Late in the Pacific Time day (<= 3.5h left) with abundant unused quota (> 50%), gently upgrade
 *    coding quality so unused free-tier daily tokens are maximized rather than wasted.
 */
export function selectModelRoute(
  state,
  {
    task = "triage",
    priority = "medium",
    complexity = 2,
    attempt = 1,
    estimatedTokens = 4000,
    now = new Date(),
  } = {},
  catalog = DEFAULT_MODEL_CATALOG,
  env = process.env
) {
  const liteModel = env.GEMINI_LITE_MODEL || "gemini-3.1-flash-lite";
  const stdModel = env.GEMINI_STD_MODEL || "gemini-4-hydrogen";
  const deepModel = env.GEMINI_DEEP_MODEL || stdModel;

  const hoursLeft = getHoursUntilPacificMidnight(now);
  const stdBudget = getRemainingBudget(state, stdModel, now, catalog);
  const stdPct = Math.min(stdBudget.rpdPct, stdBudget.tpdPct);
  const scarceMode = stdPct < 25;
  const abundantEndOfDay = hoursLeft <= 3.5 && stdPct >= 50;

  /** @type {Array<{ tier: number, model: string, thinkingLevel: string, reason: string }>} */
  let candidates = [];

  const isCheapTask =
    task === "triage" ||
    task === "classify" ||
    task === "info_check" ||
    task === "file_locate" ||
    task === "changelog";

  if (isCheapTask) {
    // Always prefer ultra-high-quota Flash-Lite first; only fall back to Hydrogen LOW if Lite is exhausted
    candidates = [
      {
        tier: 1,
        model: liteModel,
        thinkingLevel: THINKING_LEVELS.LOW,
        reason: `Cheap task (${task}) routed to high-quota Flash-Lite to protect scarce reasoning tokens`,
      },
      {
        tier: 2,
        model: stdModel,
        thinkingLevel: THINKING_LEVELS.LOW,
        reason: `Fallback from exhausted ${liteModel} to ${stdModel} (LOW thinking)`,
      },
    ];
  } else if (task === "proactive_scan") {
    candidates = [
      {
        tier: 1,
        model: liteModel,
        thinkingLevel: THINKING_LEVELS.MEDIUM,
        reason: "End-of-day proactive scan uses high-quota Flash-Lite first",
      },
      {
        tier: 2,
        model: stdModel,
        thinkingLevel: THINKING_LEVELS.LOW,
        reason: "End-of-day proactive scan fallback to Hydrogen LOW",
      },
    ];
  } else if (task === "continuous_audit") {
    // Use Hydrogen MEDIUM when ample free quota remains for deep bug/perf detection; drop to Flash-Lite when <35% to protect solver budget
    if (stdPct >= 35) {
      candidates = [
        {
          tier: 2,
          model: stdModel,
          thinkingLevel: THINKING_LEVELS.MEDIUM,
          reason: `Continuous audit routed to ${stdModel} MEDIUM (${stdPct}% free quota available)`,
        },
        {
          tier: 1,
          model: liteModel,
          thinkingLevel: THINKING_LEVELS.HIGH,
          reason: "Continuous audit fallback to high-quota Flash-Lite",
        },
      ];
    } else {
      candidates = [
        {
          tier: 1,
          model: liteModel,
          thinkingLevel: THINKING_LEVELS.HIGH,
          reason: `Preserving Hydrogen quota (${stdPct}% left) — continuous audit routed to Flash-Lite HIGH`,
        },
      ];
    }
  } else if (task === "solve_draft") {
    // Fast initial code draft using high-quota Flash-Lite with MINIMAL thinking (preserves scarce Hydrogen tokens)
    candidates = [
      {
        tier: 1,
        model: liteModel,
        thinkingLevel: THINKING_LEVELS.MINIMAL,
        reason: `Fast free-tier code draft on high-quota ${liteModel} (MINIMAL thinking) to conserve scarce ${stdModel} tokens`,
      },
      {
        tier: 2,
        model: stdModel,
        thinkingLevel: THINKING_LEVELS.LOW,
        reason: `Fallback fast draft to ${stdModel} (LOW thinking) because ${liteModel} is unavailable`,
      },
    ];
  } else if (task === "solve_review") {
    // Stronger-model review & correction of a fast draft (reads compact diff + touched files)
    const isCritical = priority === "critical";
    const isHard = complexity >= 4 || isCritical || attempt >= 2;
    const ultraScarce = stdPct < 15;

    if (isHard) {
      const deepCfg = catalog[deepModel];
      const deepLevel =
        attempt >= 2 && deepCfg?.supportsXHighThinking
          ? THINKING_LEVELS.XHIGH
          : THINKING_LEVELS.HIGH;
      candidates = [
        {
          tier: 3,
          model: deepModel,
          thinkingLevel: deepLevel,
          reason: `Deep review & correction on ${deepModel} (${deepLevel}) for high-complexity/critical draft`,
        },
        {
          tier: 2,
          model: stdModel,
          thinkingLevel: THINKING_LEVELS.MEDIUM,
          reason: `Standard review fallback on ${stdModel} (MEDIUM)`,
        },
        {
          tier: 1,
          model: liteModel,
          thinkingLevel: THINKING_LEVELS.HIGH,
          reason: `High-thinking review fallback on ${liteModel} when ${stdModel} quota is exhausted`,
        },
      ];
    } else if (ultraScarce && complexity <= 2) {
      candidates = [
        {
          tier: 1,
          model: liteModel,
          thinkingLevel: THINKING_LEVELS.HIGH,
          reason: `Preserving last ${stdModel} quota (${stdPct}% left) — reviewing simple draft with ${liteModel} (HIGH thinking)`,
        },
        {
          tier: 2,
          model: stdModel,
          thinkingLevel: THINKING_LEVELS.MEDIUM,
          reason: `Fallback review on ${stdModel} (MEDIUM)`,
        },
      ];
    } else {
      const reviewLevel = abundantEndOfDay ? THINKING_LEVELS.HIGH : THINKING_LEVELS.MEDIUM;
      candidates = [
        {
          tier: 2,
          model: stdModel,
          thinkingLevel: reviewLevel,
          reason: `Reviewing & correcting fast draft with ${stdModel} (${reviewLevel} thinking)`,
        },
        {
          tier: 1,
          model: liteModel,
          thinkingLevel: THINKING_LEVELS.HIGH,
          reason: `Fallback review on ${liteModel} (HIGH thinking) when ${stdModel} quota is exhausted`,
        },
      ];
    }
  } else {
    // Coding / Solving / Fixing tasks
    const isCritical = priority === "critical";
    const isRetry = attempt >= 2;
    const isComplex = complexity >= 4 || isCritical || isRetry;
    const isSimple = complexity <= 2 && !isCritical && !isRetry;

    if (isComplex) {
      const deepCfg = catalog[deepModel];
      const deepLevel =
        isRetry && deepCfg?.supportsXHighThinking
          ? THINKING_LEVELS.XHIGH
          : THINKING_LEVELS.HIGH;
      candidates = [
        {
          tier: 3,
          model: deepModel,
          thinkingLevel: deepLevel,
          reason: `Complex/critical/retry solve (complexity=${complexity}, priority=${priority}, attempt=${attempt})`,
        },
        {
          tier: 2,
          model: stdModel,
          thinkingLevel: THINKING_LEVELS.MEDIUM,
          reason: "Balanced coding fallback when deep tier is unavailable",
        },
        {
          tier: 1,
          model: liteModel,
          thinkingLevel: THINKING_LEVELS.HIGH,
          reason: "Emergency high-quota fallback when Hydrogen daily cap is reached",
        },
      ];
    } else if (isSimple && (scarceMode || priority === "low")) {
      // Save Hydrogen quota when task is simple & either low-priority or scarce budget!
      candidates = [
        {
          tier: 1,
          model: liteModel,
          thinkingLevel: THINKING_LEVELS.MEDIUM,
          reason: scarceMode
            ? `Scarce Hydrogen budget (${stdPct}% left) — routing simple fix to Flash-Lite`
            : "Low-priority simple task routed to Flash-Lite first",
        },
        {
          tier: 2,
          model: stdModel,
          thinkingLevel: THINKING_LEVELS.LOW,
          reason: "Fallback to Hydrogen LOW if Flash-Lite unavailable",
        },
      ];
    } else {
      // Standard complexity (or simple high/medium priority when plenty of budget remains)
      const level = abundantEndOfDay ? THINKING_LEVELS.HIGH : THINKING_LEVELS.MEDIUM;
      candidates = [
        {
          tier: 2,
          model: stdModel,
          thinkingLevel: level,
          reason: abundantEndOfDay
            ? `Plenty of free budget (${stdPct}%) near PT reset — using ${level} thinking`
            : `Standard solve (complexity=${complexity}, priority=${priority})`,
        },
        {
          tier: 1,
          model: liteModel,
          thinkingLevel: THINKING_LEVELS.HIGH,
          reason: "Fallback to Flash-Lite when Hydrogen quota is exhausted",
        },
      ];
    }
  }

  // Deduplicate identical (model, thinkingLevel) pairs while keeping order
  const deduped = [];
  const seen = new Set();
  for (const c of candidates) {
    const cfg = catalog[c.model];
    if (!cfg) continue;
    let level = c.thinkingLevel;
    // Enforce Gemini API constraints: Gemini 4 does NOT support MINIMAL; only Flash-Lite does.
    if (cfg.isGemini4 && level === THINKING_LEVELS.MINIMAL) level = THINKING_LEVELS.LOW;
    if (!cfg.supportsXHighThinking && level === THINKING_LEVELS.XHIGH) level = THINKING_LEVELS.HIGH;

    const key = `${c.model}:${level}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const rem = getRemainingBudget(state, c.model, now, catalog);
    deduped.push({
      ...c,
      thinkingLevel: level,
      remaining: rem,
      fitsTokenBudget: !rem.dailyExhausted && rem.tpdRemaining >= estimatedTokens,
    });
  }

  // Filter out models whose daily budget is completely exhausted, preserving fallback order
  const viable = deduped.filter((c) => c.fitsTokenBudget);
  return viable;
}

/**
 * Picks the highest-priority open issue from a list of GitHub issues.
 */
export function rankIssuesForWork(issues = []) {
  const priorityScore = (labels) => {
    const names = new Set((labels || []).map((l) => (typeof l === "string" ? l : l.name).toLowerCase()));
    if (names.has("priority:critical")) return 100;
    if (names.has("priority:high")) return 75;
    if (names.has("priority:medium")) return 50;
    if (names.has("priority:low")) return 25;
    return 40;
  };
  const typeBonus = (labels) => {
    const names = new Set((labels || []).map((l) => (typeof l === "string" ? l : l.name).toLowerCase()));
    if (names.has("type:bug")) return 15;
    if (names.has("type:compat")) return 12;
    if (names.has("type:performance")) return 8;
    return 0;
  };

  return [...issues]
    .filter((iss) => {
      if (!iss || iss.pull_request) return false;
      const names = new Set((iss.labels || []).map((l) => (typeof l === "string" ? l : l.name).toLowerCase()));
      if (!names.has("status:ready-for-ai")) return false;
      if (names.has("status:needs-info") || names.has("status:ai-in-progress") || names.has("status:ai-blocked")) {
        return false;
      }
      return true;
    })
    .sort((a, b) => {
      const sa = priorityScore(a.labels) + typeBonus(a.labels);
      const sb = priorityScore(b.labels) + typeBonus(b.labels);
      if (sb !== sa) return sb - sa;
      return (a.number || 0) - (b.number || 0);
    });
}
