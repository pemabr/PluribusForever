/**
 * Timeout Management, Checkpoint/Resume Handoff, Stale-Lock Recovery & Escalation Helpers
 *
 * Prevents GitHub Actions timeouts from ever abandoning an issue in `status:ai-in-progress`:
 * - Tracks remaining soft time budget before the hard runner kill (`timeout-minutes: 60`).
 * - Serializes/parses structured checkpoints in issue comments so a continuation run picks up
 *   exactly where the previous runner paused (preserving target files, failed attempt counts,
 *   and exact validation/simulator error feedback).
 * - Detects stale `status:ai-in-progress` locks left behind by crashed or force-killed runners.
 * - Enforces that free-tier attempts fail `freeMaxAttempts` times (default: 3) before escalating
 *   to paid `gemini-4-neon` in Plan Mode (`HIGH`) guided by `gemini-decision-1`.
 */

export const CHECKPOINT_PREFIX = "<!-- pluribus-solver-checkpoint:";
export const CHECKPOINT_SUFFIX = "-->";

export const DEFAULT_SOFT_TIMEOUT_MIN = 45;
export const DEFAULT_MIN_ATTEMPT_HEADROOM_MIN = 10;
export const DEFAULT_STALE_LOCK_MIN = 90;
export const DEFAULT_MAX_HANDOFFS = 4;
export const DEFAULT_FREE_MAX_ATTEMPTS = 3;
export const DEFAULT_PAID_MAX_ATTEMPTS = 2;
export const DEFAULT_PAID_THINKING_LEVEL = "HIGH";
export const DEFAULT_PAID_PLAN_MODE = true;

export function parseSolverCheckpoint(comments = []) {
  for (let i = comments.length - 1; i >= 0; i--) {
    const body = String(comments[i]?.body || "");
    const startIdx = body.lastIndexOf(CHECKPOINT_PREFIX);
    if (startIdx === -1) continue;
    const jsonStart = startIdx + CHECKPOINT_PREFIX.length;
    const endIdx = body.indexOf(CHECKPOINT_SUFFIX, jsonStart);
    if (endIdx === -1) continue;
    const rawJson = body.slice(jsonStart, endIdx).trim();
    try {
      const parsed = JSON.parse(rawJson);
      if (parsed && typeof parsed === "object") {
        return {
          targetFiles: Array.isArray(parsed.targetFiles) ? parsed.targetFiles.filter((f) => typeof f === "string") : [],
          completedFreeAttempts: Math.max(0, Number(parsed.completedFreeAttempts) || 0),
          completedPaidAttempts: Math.max(0, Number(parsed.completedPaidAttempts) || 0),
          handoffCount: Math.max(0, Number(parsed.handoffCount) || 0),
          lastValidationFeedback: String(parsed.lastValidationFeedback || ""),
          lastModelUsed: String(parsed.lastModelUsed || ""),
          phase: parsed.phase === "paid_neon" ? "paid_neon" : "free",
        };
      }
    } catch {
      // Ignore malformed checkpoint markers
    }
  }
  return null;
}

export function formatSolverCheckpointComment(checkpoint, agentMarker = "<!-- pluribus-gemini-agent -->") {
  const safePayload = {
    targetFiles: (checkpoint.targetFiles || []).slice(0, 8),
    completedFreeAttempts: Math.max(0, Number(checkpoint.completedFreeAttempts) || 0),
    completedPaidAttempts: Math.max(0, Number(checkpoint.completedPaidAttempts) || 0),
    handoffCount: Math.max(0, Number(checkpoint.handoffCount) || 0),
    lastValidationFeedback: String(checkpoint.lastValidationFeedback || "").slice(0, 1800),
    lastModelUsed: String(checkpoint.lastModelUsed || ""),
    phase: checkpoint.phase === "paid_neon" ? "paid_neon" : "free",
    savedAt: new Date().toISOString(),
  };

  const phaseLabel =
    safePayload.phase === "paid_neon"
      ? "paid `gemini-4-neon` Plan Mode (`HIGH` + `gemini-decision-1`) escalation"
      : `free-tier attempt ${safePayload.completedFreeAttempts + 1}`;

  return [
    agentMarker,
    `${CHECKPOINT_PREFIX}${JSON.stringify(safePayload)}${CHECKPOINT_SUFFIX}`,
    `⏱️ **Time-budget checkpoint saved (handoff #${safePayload.handoffCount}):** Pausing cleanly before the workflow time limit so no progress is lost.`,
    `- **Completed attempts:** ${safePayload.completedFreeAttempts} free-tier, ${safePayload.completedPaidAttempts} paid Neon`,
    `- **Next step:** Automatically resuming in a fresh workflow runner at **${phaseLabel}**.`,
  ].join("\n");
}

export function getTimeBudgetStatus({
  startedAtMs,
  nowMs = Date.now(),
  softBudgetMs = DEFAULT_SOFT_TIMEOUT_MIN * 60_000,
  minHeadroomMs = DEFAULT_MIN_ATTEMPT_HEADROOM_MIN * 60_000,
}) {
  const elapsedMs = Math.max(0, nowMs - startedAtMs);
  const remainingMs = Math.max(0, softBudgetMs - elapsedMs);
  return {
    elapsedMs,
    remainingMs,
    canStartAttempt: remainingMs >= minHeadroomMs,
    elapsedMin: Math.round((elapsedMs / 60_000) * 10) / 10,
    remainingMin: Math.round((remainingMs / 60_000) * 10) / 10,
  };
}

/**
 * Decides the next solving step given completed attempts and whether a paid key is available.
 * Enforces that free-tier attempts MUST fail `freeMaxAttempts` times (default 3) before
 * `gemini-4-neon` Plan Mode (`HIGH` + `gemini-decision-1`) is invoked (unless `forcePaidNeon` was explicitly requested via dispatch).
 */
export function decideNextSolvePhase({
  completedFreeAttempts = 0,
  completedPaidAttempts = 0,
  freeMaxAttempts = DEFAULT_FREE_MAX_ATTEMPTS,
  paidMaxAttempts = DEFAULT_PAID_MAX_ATTEMPTS,
  hasPaidKey = false,
  forcePaidNeon = false,
  allowPaidEscalation = true,
}) {
  // Never fail or skip free tier if forcePaidNeon was toggled without a valid/available paid key
  const effectiveForcePaid = Boolean(forcePaidNeon && hasPaidKey);
  if (!effectiveForcePaid && completedFreeAttempts < freeMaxAttempts) {
    return {
      phase: "free",
      attemptNumber: completedFreeAttempts + 1,
      totalInPhase: freeMaxAttempts,
    };
  }
  if (hasPaidKey && (effectiveForcePaid || allowPaidEscalation) && completedPaidAttempts < paidMaxAttempts) {
    return {
      phase: "paid_neon",
      attemptNumber: completedPaidAttempts + 1,
      totalInPhase: paidMaxAttempts,
    };
  }
  return {
    phase: "exhausted",
    attemptNumber: 0,
    totalInPhase: 0,
  };
}

/**
 * Classifies paid Gemini API errors so quota exhaustion or invalid/unbilled paid keys
 * NEVER crash the workflow.
 */
export function classifyPaidApiError(err) {
  const msg = String(err?.message || err || "").toLowerCase();
  const status = Number(err?.status || err?.code || 0);
  if (
    status === 429 ||
    msg.includes("429") ||
    msg.includes("resource_exhausted") ||
    msg.includes("quota") ||
    msg.includes("rate limit") ||
    msg.includes("spending") ||
    msg.includes("billing")
  ) {
    return "PAID_QUOTA_EXHAUSTED";
  }
  if (
    status === 401 ||
    status === 403 ||
    msg.includes("api_key_invalid") ||
    msg.includes("api key not valid") ||
    msg.includes("permission_denied") ||
    msg.includes("unauthenticated")
  ) {
    return "PAID_KEY_UNAVAILABLE";
  }
  return "PAID_API_ERROR";
}

/**
 * Detects transient Gemini API outage / high-demand spikes (HTTP 500/502/503/504,
 * UNAVAILABLE, "high demand") so workflows pause cleanly without failing CI.
 */
export function isTransientUnavailableError(err) {
  if (!err) return false;
  if (err?.code === "TRANSIENT_API_UNAVAILABLE") return true;
  const status = Number(err?.status || err?.code || 0);
  if (status === 500 || status === 502 || status === 503 || status === 504) return true;
  const msg = String(err?.message || err || "").toLowerCase();
  return (
    msg.includes('"code":503') ||
    msg.includes(" 503") ||
    msg.includes("503 ") ||
    msg.includes("unavailable") ||
    msg.includes("high demand") ||
    msg.includes("overloaded")
  );
}

/**
 * Protects paid API spend during infinite autonomous development:
 * - User-created issues, CI failures, and high/critical auto-audit bugs may escalate to paid Neon after 3 free failures.
 * - Low/medium priority `source:auto-audit` optimizations stay free-tier only unless `allowPaidOnAutoAudit` is explicitly enabled.
 */
export function allowPaidEscalationForIssue(issue, { allowPaidOnAutoAudit = false } = {}) {
  if (allowPaidOnAutoAudit) return true;
  const labels = new Set((issue?.labels || []).map((l) => (typeof l === "string" ? l : l.name).toLowerCase()));
  if (!labels.has("source:auto-audit")) return true;
  return labels.has("priority:critical") || labels.has("priority:high");
}

/**
 * Finds open issues stuck with `status:ai-in-progress` whose last update exceeds `staleThresholdMs`.
 * Because the hard workflow timeout is 60 min, any issue untouched for >= 90 min cannot possibly
 * have an active solver running on it and must be automatically reclaimed.
 */
export function findStaleInProgressIssues(
  openIssues = [],
  nowMs = Date.now(),
  staleThresholdMs = DEFAULT_STALE_LOCK_MIN * 60_000
) {
  const stale = [];
  for (const iss of openIssues || []) {
    if (!iss || iss.pull_request || iss.state === "closed") continue;
    const labels = new Set((iss.labels || []).map((l) => (typeof l === "string" ? l : l.name).toLowerCase()));
    if (!labels.has("status:ai-in-progress")) continue;
    const updatedMs = Date.parse(iss.updated_at || iss.created_at || "");
    if (!Number.isFinite(updatedMs)) continue;
    const ageMs = nowMs - updatedMs;
    if (ageMs >= staleThresholdMs) {
      stale.push({
        issue: iss,
        ageMin: Math.round(ageMs / 60_000),
      });
    }
  }
  return stale;
}

/**
 * Pure request-config builder for paid escalation calls (defaults to `gemini-4-neon` on `HIGH` for Plan Mode).
 * Enforces Gemini 4 API constraints (no deprecated sampling params, no thinkingBudget, no MINIMAL on Gemini 4).
 */
export function buildPaidNeonRequestConfig({
  model = "gemini-4-neon",
  thinkingLevel = DEFAULT_PAID_THINKING_LEVEL,
  systemInstruction = "",
  responseSchema = null,
} = {}) {
  const modelId = String(model || "gemini-4-neon").trim();
  const supportsXHigh = modelId === "gemini-4-neon" || modelId === "gemini-4-hydrogen";
  const isGemini4 = modelId.startsWith("gemini-4-");
  const requested = String(thinkingLevel || DEFAULT_PAID_THINKING_LEVEL).trim().toUpperCase();
  let normalizedLevel = requested || DEFAULT_PAID_THINKING_LEVEL;
  if (isGemini4 && normalizedLevel === "MINIMAL") {
    normalizedLevel = "LOW";
  }
  if (!supportsXHigh && normalizedLevel === "XHIGH") {
    normalizedLevel = "HIGH";
  }

  const config = {
    systemInstruction,
    thinkingConfig: { thinkingLevel: normalizedLevel },
  };
  if (responseSchema) {
    config.responseMimeType = "application/json";
    config.responseSchema = responseSchema;
  }
  return { modelId, thinkingLevel: normalizedLevel, config };
}

/**
 * Caps output tokens per task so lightweight models (e.g. Flash-Lite MINIMAL) can never enter
 * a 200K-char runaway repetition loop that truncates JSON and burns daily free-tier quota.
 */
export function getMaxOutputTokensForTask(task = "solve") {
  if (task === "triage" || task === "classify" || task === "info_check" || task === "file_locate" || task === "changelog") {
    return 8192;
  }
  if (task === "solve_draft" || task === "solve_review" || task === "proactive_scan" || task === "continuous_audit") {
    return 16384;
  }
  return 32768;
}

/**
 * Safely parses structured JSON model output, stripping accidental markdown fences and tagging
 * truncated/malformed JSON with `code = "INVALID_MODEL_JSON"` so callers can cascade/retry cleanly.
 */
export function parseModelJson(rawText, { finishReason = "" } = {}) {
  let cleaned = String(rawText ?? "").trim();
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  }
  if (!cleaned) {
    const err = new SyntaxError("Model returned empty JSON output.");
    err.code = "INVALID_MODEL_JSON";
    err.finishReason = finishReason;
    throw err;
  }
  try {
    return JSON.parse(cleaned);
  } catch (parseErr) {
    const reasonNote = finishReason ? ` (finishReason=${finishReason})` : "";
    const err = new SyntaxError(
      `Malformed/truncated JSON from model${reasonNote} [len=${cleaned.length}]: ${parseErr.message}`
    );
    err.code = "INVALID_MODEL_JSON";
    err.finishReason = finishReason;
    err.cause = parseErr;
    throw err;
  }
}
