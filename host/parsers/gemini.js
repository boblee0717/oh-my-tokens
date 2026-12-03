import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { estimateGeminiTurnCostUSD } from "../pricing.js";
import { windowCutoff, tildePath } from "../util.js";

// Parses local Gemini token logs under ~/.gemini (read-only, no credential files touched):
// 1. Gemini CLI sessions:
//    ~/.gemini/tmp/<project>/chats/session-*.jsonl (and legacy session-*.json)
//    Messages with type === "gemini" and a `tokens` object carry per-turn usage:
//    `input` INCLUDES `cached` (input + output + thoughts + tool === total), so
//    fresh input = max(0, input - cached) + tool, output = output + thoughts, cache = cached.
//    The same message `id` can be appended multiple times as tool calls update, so we
//    dedup by `id` within each file (last wins).
// 2. Antigravity / Antigravity CLI transcripts:
//    ~/.gemini/antigravity/brain/<conv>/.system_generated/logs/transcript.jsonl
//    ~/.gemini/antigravity-cli/brain/<conv>/.system_generated/logs/transcript.jsonl
//    Each model step records per-turn non-cached `input_tokens`, `cache_read_tokens`,
//    and `output_tokens` (separate from cache). Only `transcript.jsonl` is read (never
//    `transcript_full.jsonl`) to avoid double counting.

function num(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function defaultBaseDir() {
  const override = process.env.GEMINI_HOME?.trim();
  return override || join(homedir(), ".gemini");
}

async function listDir(dir) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function findGeminiCliSessions(baseDir) {
  const out = [];
  const tmpDir = join(baseDir, "tmp");
  for (const proj of await listDir(tmpDir)) {
    if (!proj.isDirectory()) continue;
    const chatsDir = join(tmpDir, proj.name, "chats");
    for (const f of await listDir(chatsDir)) {
      if (!f.isFile()) continue;
      if (f.name.startsWith("session-") && (f.name.endsWith(".jsonl") || f.name.endsWith(".json"))) {
        out.push(join(chatsDir, f.name));
      }
    }
  }
  return out;
}

async function findAntigravityTranscripts(baseDir) {
  const out = [];
  for (const sub of ["antigravity", "antigravity-cli"]) {
    const brainDir = join(baseDir, sub, "brain");
    for (const conv of await listDir(brainDir)) {
      if (!conv.isDirectory()) continue;
      const logsDir = join(brainDir, conv.name, ".system_generated", "logs");
      for (const f of await listDir(logsDir)) {
        if (f.isFile() && f.name === "transcript.jsonl") {
          out.push(join(logsDir, f.name));
        }
      }
    }
  }
  return out;
}

function geminiCliMessageToEvent(o) {
  if (!o || o.type !== "gemini" || !o.tokens || typeof o.tokens !== "object") return null;
  const ts = Date.parse(o.timestamp ?? "");
  if (Number.isNaN(ts)) return null;
  const u = o.tokens;
  const cacheTokens = num(u.cached);
  const inputTokens = Math.max(0, num(u.input) - cacheTokens) + num(u.tool);
  const outputTokens = num(u.output) + num(u.thoughts);
  if (inputTokens + outputTokens + cacheTokens === 0) return null;
  return {
    ts,
    model: typeof o.model === "string" && o.model ? o.model : "unknown",
    inputTokens,
    outputTokens,
    cacheTokens,
  };
}

function parseGeminiCliJsonl(text) {
  const byId = new Map();
  let seq = 0;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let o;
    try {
      o = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const ev = geminiCliMessageToEvent(o);
    if (!ev) continue;
    const key = typeof o.id === "string" && o.id ? o.id : `__line_${seq++}`;
    byId.set(key, ev);
  }
  return [...byId.values()];
}

function parseGeminiCliJson(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
  const byId = new Map();
  let seq = 0;
  for (const m of messages) {
    const ev = geminiCliMessageToEvent(m);
    if (!ev) continue;
    const key = typeof m.id === "string" && m.id ? m.id : `__msg_${seq++}`;
    byId.set(key, ev);
  }
  return [...byId.values()];
}

function parseAntigravityTranscript(text) {
  const byStep = new Map();
  let seq = 0;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let o;
    try {
      o = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!o || typeof o !== "object") continue;
    const inputTokens = num(o.input_tokens);
    const outputTokens = num(o.output_tokens);
    const cacheTokens = num(o.cache_read_tokens) + num(o.cache_creation_tokens);
    if (inputTokens + outputTokens + cacheTokens === 0) continue;
    const ts = Date.parse(o.created_at ?? o.timestamp ?? "");
    if (Number.isNaN(ts)) continue;
    const key = o.step_index != null ? `step:${o.step_index}` : `__line_${seq++}`;
    byStep.set(key, {
      ts,
      model: typeof o.model === "string" && o.model ? o.model : "unknown",
      inputTokens,
      outputTokens,
      cacheTokens,
      cacheCreationTokens: num(o.cache_creation_tokens),
    });
  }
  return [...byStep.values()];
}

export async function parseGeminiUsage(opts = {}) {
  const baseDir = opts.baseDir ?? defaultBaseDir();
  const now = opts.now ?? new Date();
  const windows = opts.windows ?? ["today", "7d", "30d"];
  const source = tildePath(baseDir);

  const events = [];

  for (const f of await findGeminiCliSessions(baseDir)) {
    let text;
    try {
      text = await readFile(f, "utf8");
    } catch {
      continue;
    }
    events.push(...(f.endsWith(".jsonl") ? parseGeminiCliJsonl(text) : parseGeminiCliJson(text)));
  }

  for (const f of await findAntigravityTranscripts(baseDir)) {
    let text;
    try {
      text = await readFile(f, "utf8");
    } catch {
      continue;
    }
    events.push(...parseAntigravityTranscript(text));
  }

  const records = [];
  const updatedAt = now.toISOString();
  const nowMs = now.getTime();
  for (const window of windows) {
    const cutoff = windowCutoff(window, now);
    const byModel = new Map();
    for (const e of events) {
      if (e.ts < cutoff || e.ts > nowMs) continue;
      const arr = byModel.get(e.model) ?? [];
      arr.push(e);
      byModel.set(e.model, arr);
    }
    for (const [model, group] of byModel) {
      const tokens = {
        id: `gemini:${model}:${window}:measured_tokens`,
        provider: "gemini",
        model,
        metricType: "measured_tokens",
        source,
        window,
        inputTokens: group.reduce((s, e) => s + e.inputTokens, 0),
        outputTokens: group.reduce((s, e) => s + e.outputTokens, 0),
        cacheTokens: group.reduce((s, e) => s + e.cacheTokens, 0),
        requests: group.length,
        costUSD: null,
        balance: null,
        currency: null,
        updatedAt,
        confidence: "high",
        warnings: [
          "`requests` counts LLM turns across Gemini CLI and Antigravity, not user prompts",
        ],
      };
      records.push(tokens);
      const costs = group.map(estimateGeminiTurnCostUSD);
      if (costs.every((cost) => cost !== null)) {
        records.push({
          ...tokens,
          id: `gemini:${model}:${window}:estimated_cost`,
          metricType: "estimated_cost",
          inputTokens: 0,
          outputTokens: 0,
          cacheTokens: 0,
          costUSD: costs.reduce((sum, cost) => sum + cost, 0),
          currency: "USD",
          confidence: "low",
          warnings: ["Token usage valued at Google Standard API text rates; subscription charges may differ."],
        });
      }
    }
  }
  return records;
}
