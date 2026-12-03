const MODEL_PRICES = {
  // OpenRouter list prices, USD per MTok. Cache read is 10% of input; cache write is 125%.
  "gpt-5.6-luna": { inputPerMTok: 1, outputPerMTok: 6, cacheWritePerMTok: 1.25, cacheReadPerMTok: 0.1 },
  "gpt-5.6-luna-pro": { inputPerMTok: 1, outputPerMTok: 6, cacheWritePerMTok: 1.25, cacheReadPerMTok: 0.1 },
  "gpt-5.6-terra": { inputPerMTok: 2.5, outputPerMTok: 15, cacheWritePerMTok: 3.125, cacheReadPerMTok: 0.25 },
  "gpt-5.6-terra-pro": { inputPerMTok: 2.5, outputPerMTok: 15, cacheWritePerMTok: 3.125, cacheReadPerMTok: 0.25 },
  "gpt-5.6-sol": { inputPerMTok: 5, outputPerMTok: 30, cacheWritePerMTok: 6.25, cacheReadPerMTok: 0.5 },
  "gpt-5.6-sol-pro": { inputPerMTok: 5, outputPerMTok: 30, cacheWritePerMTok: 6.25, cacheReadPerMTok: 0.5 },
};

const FAMILY_PRICES = {
  // Claude Fable 5 / Mythos 5 — $10 in / $50 out per MTok; cache write 1.25x, cache read 0.1x input
  fable: { inputPerMTok: 10, outputPerMTok: 50, cacheWritePerMTok: 12.5, cacheReadPerMTok: 1 },
  mythos: { inputPerMTok: 10, outputPerMTok: 50, cacheWritePerMTok: 12.5, cacheReadPerMTok: 1 },
  // Opus 4.6/4.7/4.8 — $5 in / $25 out per MTok (the old $15/$75 was Claude 3 Opus, retired Jan 2026)
  opus: { inputPerMTok: 5, outputPerMTok: 25, cacheWritePerMTok: 6.25, cacheReadPerMTok: 0.5 },
  sonnet: { inputPerMTok: 3, outputPerMTok: 15, cacheWritePerMTok: 3.75, cacheReadPerMTok: 0.3 },
  haiku: { inputPerMTok: 1, outputPerMTok: 5, cacheWritePerMTok: 1.25, cacheReadPerMTok: 0.1 },
  // Codex / OpenAI GPT generic fallback. Exact models are listed above.
  gpt: { inputPerMTok: 1.25, outputPerMTok: 10, cacheWritePerMTok: 1.25, cacheReadPerMTok: 0.125 },
  codex: { inputPerMTok: 1.25, outputPerMTok: 10, cacheWritePerMTok: 1.25, cacheReadPerMTok: 0.125 },
};

export function priceForModel(model) {
  if (!model) return null;
  const m = model.toLowerCase();
  if (MODEL_PRICES[m]) return MODEL_PRICES[m];
  for (const family of Object.keys(FAMILY_PRICES)) {
    if (m.includes(family)) return FAMILY_PRICES[family];
  }
  return null;
}

export function estimateCostUSD(model, t) {
  const p = priceForModel(model);
  if (!p) return null;
  return (
    (t.inputTokens * p.inputPerMTok +
      t.outputTokens * p.outputPerMTok +
      t.cacheCreationTokens * p.cacheWritePerMTok +
      t.cacheReadTokens * p.cacheReadPerMTok) /
    1_000_000
  );
}

// Google Standard text rates in USD per million [input, output, cached input] tokens.
// https://ai.google.dev/gemini-api/docs/pricing
const GEMINI_TEXT_RATES = new Map([
  ["gemini-4-neon", [3, 15, 0.15]],
  ["gemini-4-hydrogen", [1.5, 7.5, 0.075]],
  ["gemini-3-flash-preview", [0.5, 3, 0.05]],
  ["gemini-3-flash", [0.5, 3, 0.05]],
  ["gemini-3.5-flash-lite", [0.3, 2.5, 0.03]],
  ["gemini-3.1-flash-lite", [0.25, 1.5, 0.025]],
  ["gemini-2.5-flash", [0.3, 2.5, 0.03]],
  ["gemini-2.5-flash-lite", [0.1, 0.4, 0.01]],
]);

export function estimateGeminiTurnCostUSD(turn) {
  const model = turn.model.toLowerCase().replace(/-(low|medium|high|xhigh)$/, "").replace(/-tiered$/, "");
  const fresh = turn.inputTokens + (turn.cacheCreationTokens ?? 0);
  const cached = turn.cacheTokens - (turn.cacheCreationTokens ?? 0);
  const longPrompt = fresh + cached > 200_000;
  let rates = GEMINI_TEXT_RATES.get(model);
  switch (model) {
    case "gemini-4-carbon":
    case "gemini-4-argon":
      rates = turn.ts < Date.UTC(2026, 11, 1) ? [2, 10, 0.1] : [4, 20, 0.2];
      break;
    case "gemini-3.8-flash":
      rates = turn.ts < Date.UTC(2027, 0, 1) ? [0.75, 3.75, 0.075] : [1.5, 7.5, 0.15];
      break;
    case "gemini-3.1-pro":
    case "gemini-3.1-pro-preview":
      rates = longPrompt ? [4, 18, 0.4] : [2, 12, 0.2];
      break;
    case "gemini-2.5-pro":
      rates = longPrompt ? [2.5, 15, 0.25] : [1.25, 10, 0.125];
      break;
  }
  if (!rates) return null;
  const [inputRate, outputRate, cacheReadRate] = rates;
  return (fresh * inputRate + turn.outputTokens * outputRate + cached * cacheReadRate) / 1_000_000;
}
