import { GoogleGenAI, ThinkingLevel } from "@google/genai";
import {
  canSpend,
  recordUsage,
  recordPaidUsage,
  recordPaidQuotaExhausted,
  recordRateLimit,
  getModelCatalog,
} from "./budget.mjs";
import { selectModelRoute } from "./router.mjs";
import {
  DEFAULT_PAID_THINKING_LEVEL,
  buildPaidNeonRequestConfig,
  classifyPaidApiError,
  getMaxOutputTokensForTask,
  parseModelJson,
} from "./checkpoint.mjs";
export { evaluateWithDecisionModel } from "./decisions.mjs";

const THINKING_ENUM_MAP = {
  MINIMAL: ThinkingLevel.MINIMAL,
  LOW: ThinkingLevel.LOW,
  MEDIUM: ThinkingLevel.MEDIUM,
  HIGH: ThinkingLevel.HIGH,
  XHIGH: ThinkingLevel.XHIGH ?? "XHIGH",
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withCallTimeout(promise, timeoutMs, label = "Gemini API call") {
  if (!timeoutMs || timeoutMs <= 0) return promise;
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)}s`);
      err.code = "CALL_TIMEOUT";
      reject(err);
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function parseRetryAfterSec(err) {
  const msg = String(err?.message || err || "");
  const m = msg.match(/retry(?:\s+in|\s+after)?\s*[:=]?\s*(\d+(?:\.\d+)?)\s*s/i);
  if (m) return Math.ceil(Number(m[1]));
  const hdr = err?.response?.headers?.get?.("retry-after");
  if (hdr && !Number.isNaN(Number(hdr))) return Math.ceil(Number(hdr));
  return null;
}

export function createGeminiClient(apiKey = process.env.GEMINI_API_KEY) {
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not set in environment.");
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

/**
 * Creates a separate Gemini client backed by the paid escalation token (`GEMINI_PAID_API_KEY`).
 * Returns `null` when no paid token is configured so the free-tier workflow still runs cleanly.
 */
export function createPaidGeminiClient(apiKey = process.env.GEMINI_PAID_API_KEY) {
  const trimmed = String(apiKey || "").trim();
  if (!trimmed) return null;
  return new GoogleGenAI({
    apiKey: trimmed,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

/**
 * Creates a dedicated `v1beta` Gemini client for the Decisions API (`gemini-decision-1`).
 * Keeping this separate preserves the default `v1` client for standard generateContent routes.
 */
export function createDecisionsClient(apiKey = process.env.GEMINI_PAID_API_KEY || process.env.GEMINI_API_KEY) {
  const trimmed = String(apiKey || "").trim();
  if (!trimmed) return null;
  return new GoogleGenAI({
    apiKey: trimmed,
    apiVersion: "v1beta",
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

/**
 * Execute a structured JSON or text generation call with:
 * - Pre-flight `ai.models.countTokens` estimation
 * - Automatic task-based model selection (`router.mjs`)
 * - Exact token accounting (`budget.mjs`)
 * - Graceful 429 cooldown wait or automatic cascade to next free-tier model
 * - Optional per-call timeout guard so a stalled request never burns the whole runner clock
 */
export async function generateWithBudget({
  ai,
  budgetState,
  task,
  priority = "medium",
  complexity = 2,
  attempt = 1,
  systemInstruction,
  contents,
  responseSchema = null,
  timeoutMs = 12 * 60_000,
  env = process.env,
}) {
  const catalog = getModelCatalog(env);
  const roughChars =
    (typeof contents === "string" ? contents.length : JSON.stringify(contents).length) +
    (systemInstruction ? systemInstruction.length : 0);
  let estimatedTokens = Math.max(500, Math.ceil(roughChars / 3.5) + 1500);

  const route = selectModelRoute(
    budgetState,
    { task, priority, complexity, attempt, estimatedTokens },
    catalog,
    env
  );

  if (!route.length) {
    const err = new Error("ALL_FREE_TIER_MODELS_EXHAUSTED_FOR_TODAY");
    err.code = "BUDGET_EXHAUSTED";
    throw err;
  }

  let lastError = null;
  const skippedBudgetReasons = [];
  let hadRateLimitError = false;

  for (let routeIdx = 0; routeIdx < route.length; routeIdx++) {
    const choice = route[routeIdx];
    const hasNextChoice = routeIdx < route.length - 1;
    const modelId = choice.model;

    // Pre-flight exact token count (free endpoint on Gemini API)
    try {
      const countRes = await withCallTimeout(
        ai.models.countTokens({
          model: modelId,
          contents,
        }),
        30_000,
        `countTokens(${modelId})`
      );
      if (countRes && typeof countRes.totalTokens === "number") {
        estimatedTokens = countRes.totalTokens + 2000;
      }
    } catch {
      // Fall back to rough estimate if countTokens is unavailable
    }

    // Check per-minute window & daily budget before firing
    let check = canSpend(budgetState, modelId, estimatedTokens, new Date(), catalog);
    if (!check.ok && (check.reason === "rpm_window" || check.reason === "tpm_window" || check.reason === "cooldown")) {
      if (check.waitSec > 0 && check.waitSec <= 65) {
        console.log(`[Budget] Waiting ${check.waitSec}s for ${modelId} (${check.reason})...`);
        await sleep(check.waitSec * 1000);
        check = canSpend(budgetState, modelId, estimatedTokens, new Date(), catalog);
      }
    }
    if (!check.ok) {
      console.log(`[Router] Skipping ${modelId}: ${check.reason}`);
      skippedBudgetReasons.push(`${modelId}:${check.reason}`);
      continue;
    }

    const requestConfig = {
      systemInstruction,
      maxOutputTokens: getMaxOutputTokensForTask(task),
    };

    const thinkingEnum = THINKING_ENUM_MAP[choice.thinkingLevel];
    if (thinkingEnum) {
      requestConfig.thinkingConfig = { thinkingLevel: thinkingEnum };
    }

    if (responseSchema) {
      requestConfig.responseMimeType = "application/json";
      requestConfig.responseSchema = responseSchema;
    }

    // Never pass deprecated sampling params (temperature/topP/topK/candidateCount) or thinkingBudget to Gemini 4!
    console.log(
      `[Router] Calling ${modelId} (T${choice.tier}, thinking=${choice.thinkingLevel}, est=${estimatedTokens} tok) — ${choice.reason}`
    );

    let jsonRetries = 0;
    let transientRetries = 0;
    let rateLimitRetries = 0;
    let activeContents = contents;

    while (true) {
      try {
        const response = await withCallTimeout(
          ai.models.generateContent({
            model: modelId,
            contents: activeContents,
            config: requestConfig,
          }),
          timeoutMs,
          `generateContent(${modelId})`
        );

        const text = (response.text ?? "").trim();
        const finishReason = String(response?.candidates?.[0]?.finishReason || "");
        const usage = response.usageMetadata || {
          promptTokenCount: estimatedTokens,
          candidatesTokenCount: Math.ceil(text.length / 4),
          totalTokenCount: estimatedTokens + Math.ceil(text.length / 4),
        };
        recordUsage(budgetState, modelId, usage, new Date(), catalog);

        let parsed = null;
        if (responseSchema) {
          parsed = parseModelJson(text, { finishReason });
        }

        return {
          model: modelId,
          tier: choice.tier,
          thinkingLevel: choice.thinkingLevel,
          text,
          parsed,
          usage,
        };
      } catch (err) {
        lastError = err;
        const msg = String(err?.message || err || "");
        const status = Number(err?.status || err?.code || 0);

        if (err?.code === "CALL_TIMEOUT") {
          console.warn(`[Router] ${msg}; cascading/stopping current attempt.`);
          break;
        }

        if (status === 429 || msg.includes("429") || msg.includes("RESOURCE_EXHAUSTED")) {
          hadRateLimitError = true;
          const retrySec = parseRetryAfterSec(err);
          const rl = recordRateLimit(budgetState, modelId, msg, retrySec, new Date());
          console.warn(`[Budget] 429 on ${modelId} (${rl.kind}, wait=${rl.cooldownSec}s): ${msg.slice(0, 160)}`);
          if (rl.kind === "minute_cooldown" && rateLimitRetries === 0 && rl.cooldownSec <= 65) {
            rateLimitRetries++;
            await sleep(rl.cooldownSec * 1000);
            continue;
          }
          break; // Cascade to next model in fallback chain
        }

        if (
          status === 503 ||
          status === 500 ||
          status === 502 ||
          status === 504 ||
          msg.includes("503") ||
          msg.includes("UNAVAILABLE") ||
          msg.toLowerCase().includes("high demand")
        ) {
          err.code = "TRANSIENT_API_UNAVAILABLE";
          if (transientRetries < 2) {
            const waitSec = transientRetries === 0 ? 5 : 12;
            transientRetries++;
            console.warn(
              `[Router] Transient ${status || "503"} UNAVAILABLE on ${modelId} (high demand); retrying in ${waitSec}s (${transientRetries}/2)...`
            );
            await sleep(waitSec * 1000);
            continue;
          }
          console.warn(`[Router] Persistent ${status || "503"} UNAVAILABLE on ${modelId}; cascading to next model in route.`);
          break;
        }

        if (status === 404 || msg.includes("NOT_FOUND")) {
          console.warn(`[Router] Model ${modelId} returned 404 NOT_FOUND; cascading to fallback.`);
          recordRateLimit(budgetState, modelId, "daily 404 model unavailable", 0, new Date());
          break;
        }

        // JSON parse/truncation failure on schema output:
        // If MAX_TOKENS runaway happened and another fallback model exists in the route, cascade immediately
        // instead of burning another 16k output tokens repeating the same degenerate loop.
        if (err instanceof SyntaxError || err?.code === "INVALID_MODEL_JSON") {
          err.code = "INVALID_MODEL_JSON";
          const hitMaxTokens = /MAX_TOKENS/i.test(msg);
          if (hitMaxTokens && hasNextChoice) {
            console.warn(
              `[Router] Truncated MAX_TOKENS JSON from ${modelId} (${msg.slice(0, 140)}); cascading directly to next model in route.`
            );
            break;
          }
          if (jsonRetries === 0) {
            jsonRetries++;
            if (requestConfig.thinkingConfig?.thinkingLevel === THINKING_ENUM_MAP.MINIMAL) {
              requestConfig.thinkingConfig = { thinkingLevel: THINKING_ENUM_MAP.LOW };
            }
            if (typeof activeContents === "string") {
              activeContents =
                activeContents +
                "\n\nCRITICAL FORMAT REMINDER: Your previous JSON response was malformed/truncated. Return concise valid JSON with small surgical search/replace hunks (under 40 lines each) and NEVER repeat characters or dump whole files.";
            }
            console.warn(`[Router] Malformed/truncated JSON from ${modelId} (${msg.slice(0, 160)}), retrying once with stricter reminder...`);
            continue;
          }
          console.warn(`[Router] Repeated malformed/truncated JSON from ${modelId}; cascading to next model in route.`);
          break;
        }

        throw err;
      }
    }
  }

  if (!lastError) {
    const err = new Error(
      skippedBudgetReasons.length > 0
        ? `ALL_FREE_TIER_MODELS_BUDGET_SKIPPED (${skippedBudgetReasons.join(", ")})`
        : "No available Gemini free-tier model succeeded."
    );
    if (skippedBudgetReasons.length > 0) {
      err.code = "BUDGET_EXHAUSTED";
    }
    throw err;
  }

  const lastMsg = String(lastError?.message || "");
  if (
    hadRateLimitError &&
    (Number(lastError?.status || lastError?.code || 0) === 429 ||
      lastMsg.includes("429") ||
      lastMsg.includes("RESOURCE_EXHAUSTED"))
  ) {
    lastError.code = "BUDGET_EXHAUSTED";
  }

  throw lastError;
}

/**
 * Paid Escalation Call — strictly reserved for retrying hard issues that have already failed
 * multiple free-tier solving attempts. Defaults to `gemini-4-neon` on `ThinkingLevel.HIGH`
 * (Plan Mode) using the separate paid `GEMINI_PAID_API_KEY`.
 */
export async function generateWithPaidModel({
  paidAi,
  budgetState,
  model = process.env.GEMINI_PAID_MODEL || "gemini-4-neon",
  thinkingLevel = process.env.GEMINI_PAID_THINKING_LEVEL || DEFAULT_PAID_THINKING_LEVEL,
  systemInstruction,
  contents,
  responseSchema = null,
  timeoutMs = 18 * 60_000,
}) {
  if (!paidAi) {
    throw new Error("Paid Gemini client is not configured (GEMINI_PAID_API_KEY missing).");
  }

  const built = buildPaidNeonRequestConfig({
    model,
    thinkingLevel,
    systemInstruction,
    responseSchema,
  });
  const modelId = built.modelId;
  const normalizedLevel = built.thinkingLevel;
  const requestConfig = {
    ...built.config,
    maxOutputTokens: getMaxOutputTokensForTask("solve"),
    thinkingConfig: {
      thinkingLevel: THINKING_ENUM_MAP[normalizedLevel] || THINKING_ENUM_MAP.HIGH,
    },
  };

  console.log(`[Paid Escalation] Calling ${modelId} (thinking=${normalizedLevel}, paid token)...`);

  let lastError = null;
  for (let retry = 0; retry < 3; retry++) {
    try {
      const response = await withCallTimeout(
        paidAi.models.generateContent({
          model: modelId,
          contents,
          config: requestConfig,
        }),
        timeoutMs,
        `paid generateContent(${modelId})`
      );

      const text = (response.text ?? "").trim();
      const finishReason = String(response?.candidates?.[0]?.finishReason || "");
      const usage = response.usageMetadata || {
        promptTokenCount: 0,
        candidatesTokenCount: Math.ceil(text.length / 4),
        totalTokenCount: Math.ceil(text.length / 4),
      };
      if (budgetState) {
        recordPaidUsage(budgetState, modelId, usage, new Date());
      }

      let parsed = null;
      if (responseSchema) {
        parsed = parseModelJson(text, { finishReason });
      }

      return {
        model: modelId,
        tier: "paid",
        thinkingLevel: normalizedLevel,
        text,
        parsed,
        usage,
      };
    } catch (err) {
      lastError = err;
      const msg = String(err?.message || err || "");
      const status = err?.status || err?.code;

      if (err?.code === "CALL_TIMEOUT") {
        throw err;
      }

      const kind = classifyPaidApiError(err);
      if (kind === "PAID_KEY_UNAVAILABLE") {
        const keyErr = new Error(`Paid API key unavailable or invalid for ${modelId}: ${msg.slice(0, 200)}`);
        keyErr.code = "PAID_KEY_UNAVAILABLE";
        throw keyErr;
      }

      const isDailyOrBillingQuota =
        msg.toLowerCase().includes("perday") ||
        msg.toLowerCase().includes("per_day") ||
        msg.toLowerCase().includes("daily") ||
        msg.toLowerCase().includes("billing") ||
        msg.toLowerCase().includes("spending");

      if (kind === "PAID_QUOTA_EXHAUSTED") {
        if (!isDailyOrBillingQuota && retry === 0) {
          const retrySec = parseRetryAfterSec(err);
          const waitSec = retrySec ? Math.min(45, retrySec) : 10;
          console.warn(`[Paid Escalation] Transient rate limit on ${modelId}; retrying once in ${waitSec}s...`);
          await sleep(waitSec * 1000);
          continue;
        }
        if (budgetState) {
          recordPaidQuotaExhausted(budgetState, modelId, msg, new Date());
        }
        const quotaErr = new Error(`Paid quota reached for ${modelId}: ${msg.slice(0, 200)}`);
        quotaErr.code = "PAID_QUOTA_EXHAUSTED";
        throw quotaErr;
      }

      if (
        status === 503 ||
        status === 500 ||
        status === 502 ||
        status === 504 ||
        msg.includes("503") ||
        msg.includes("UNAVAILABLE") ||
        msg.toLowerCase().includes("high demand")
      ) {
        err.code = "TRANSIENT_API_UNAVAILABLE";
        if (retry < 2) {
          const waitSec = (retry + 1) * 8;
          console.warn(`[Paid Escalation] Transient ${status || "503"} on ${modelId}; retrying in ${waitSec}s...`);
          await sleep(waitSec * 1000);
          continue;
        }
      }

      if ((err instanceof SyntaxError || err?.code === "INVALID_MODEL_JSON") && retry === 0) {
        err.code = "INVALID_MODEL_JSON";
        console.warn(`[Paid Escalation] Malformed/truncated JSON from ${modelId}, retrying once...`);
        continue;
      }

      throw err;
    }
  }

  throw lastError || new Error(`Paid escalation call to ${modelId} failed.`);
}
