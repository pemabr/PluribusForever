import { GoogleGenAI, ThinkingLevel } from "@google/genai";
import { canSpend, recordUsage, recordRateLimit, getModelCatalog } from "./budget.mjs";
import { selectModelRoute } from "./router.mjs";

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
 * Execute a structured JSON or text generation call with:
 * - Pre-flight `ai.models.countTokens` estimation
 * - Automatic task-based model selection (`router.mjs`)
 * - Exact token accounting (`budget.mjs`)
 * - Graceful 429 cooldown wait or automatic cascade to next free-tier model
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

  for (const choice of route) {
    const modelId = choice.model;
    const cfg = catalog[modelId];

    // Pre-flight exact token count (free endpoint on Gemini API)
    try {
      const countRes = await ai.models.countTokens({
        model: modelId,
        contents,
      });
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
      continue;
    }

    const requestConfig = {
      systemInstruction,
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

    for (let retry = 0; retry < 2; retry++) {
      try {
        const response = await ai.models.generateContent({
          model: modelId,
          contents,
          config: requestConfig,
        });

        const text = (response.text ?? "").trim();
        const usage = response.usageMetadata || {
          promptTokenCount: estimatedTokens,
          candidatesTokenCount: Math.ceil(text.length / 4),
          totalTokenCount: estimatedTokens + Math.ceil(text.length / 4),
        };
        recordUsage(budgetState, modelId, usage, new Date(), catalog);

        let parsed = null;
        if (responseSchema) {
          parsed = JSON.parse(text || "{}");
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
        const status = err?.status || err?.code;

        if (status === 429 || msg.includes("429") || msg.includes("RESOURCE_EXHAUSTED")) {
          const retrySec = parseRetryAfterSec(err);
          const rl = recordRateLimit(budgetState, modelId, msg, retrySec, new Date());
          console.warn(`[Budget] 429 on ${modelId} (${rl.kind}, wait=${rl.cooldownSec}s): ${msg.slice(0, 160)}`);
          if (rl.kind === "minute_cooldown" && retry === 0 && rl.cooldownSec <= 65) {
            await sleep(rl.cooldownSec * 1000);
            continue;
          }
          break; // Cascade to next model in fallback chain
        }

        if (status === 503 || status === 500 || msg.includes("503") || msg.includes("UNAVAILABLE")) {
          if (retry === 0) {
            await sleep(4000);
            continue;
          }
          break;
        }

        if (status === 404 || msg.includes("NOT_FOUND")) {
          console.warn(`[Router] Model ${modelId} returned 404 NOT_FOUND; cascading to fallback.`);
          recordRateLimit(budgetState, modelId, "daily 404 model unavailable", 0, new Date());
          break;
        }

        // JSON parse failure on schema output: retry once with same model before cascading
        if (err instanceof SyntaxError && retry === 0) {
          console.warn(`[Router] Invalid JSON from ${modelId}, retrying once...`);
          continue;
        }

        throw err;
      }
    }
  }

  throw lastError || new Error("No available Gemini free-tier model succeeded.");
}
