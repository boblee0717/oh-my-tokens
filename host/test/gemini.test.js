process.env.TZ = "UTC";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseGeminiUsage } from "../parsers/gemini.js";
import { tildePath } from "../util.js";

const NOW = new Date("2026-11-23T12:00:00.000Z");

function pick(records, model, window) {
  return records.find((r) => r.model === model && r.window === window && r.metricType === "measured_tokens");
}

test("parses Gemini CLI .jsonl and legacy .json sessions with id dedup and cached-input split", async () => {
  const baseDir = await mkdtemp(join(tmpdir(), "omt-gemini-cli-"));
  try {
    const chatsA = join(baseDir, "tmp", "proj-a", "chats");
    const chatsB = join(baseDir, "tmp", "proj-b", "chats");
    await mkdir(chatsA, { recursive: true });
    await mkdir(chatsB, { recursive: true });

    // JSONL: msg-1 appears twice (tool-call update) -> counted once; input includes cached.
    await writeFile(
      join(chatsA, "session-2026-11-23T09-00-aaa.jsonl"),
      [
        JSON.stringify({ sessionId: "aaa", startTime: "2026-11-23T09:00:00.000Z" }),
        JSON.stringify({ id: "u1", timestamp: "2026-11-23T09:00:01.000Z", type: "user", content: "hi" }),
        JSON.stringify({
          id: "msg-1",
          timestamp: "2026-11-23T09:01:00.000Z",
          type: "gemini",
          model: "gemini-3-flash-preview",
          tokens: { input: 10000, output: 100, cached: 4000, thoughts: 50, tool: 20, total: 10170 },
        }),
        JSON.stringify({
          id: "msg-1",
          timestamp: "2026-11-23T09:01:00.000Z",
          type: "gemini",
          model: "gemini-3-flash-preview",
          tokens: { input: 10000, output: 100, cached: 4000, thoughts: 50, tool: 20, total: 10170 },
          toolCalls: [{ id: "tc1" }],
        }),
        JSON.stringify({
          id: "msg-old",
          timestamp: "2026-10-01T09:00:00.000Z",
          type: "gemini",
          model: "gemini-3-flash-preview",
          tokens: { input: 99999, output: 999, cached: 0, thoughts: 0, tool: 0, total: 100998 },
        }),
        "not-json",
      ].join("\n"),
    );

    // Legacy JSON format: 5 days ago -> in 7d and 30d, not today.
    await writeFile(
      join(chatsB, "session-2026-11-18T08-00-bbb.json"),
      JSON.stringify({
        sessionId: "bbb",
        messages: [
          {
            id: "msg-2",
            timestamp: "2026-11-18T08:00:00.000Z",
            type: "gemini",
            model: "gemini-3-flash-preview",
            tokens: { input: 5000, output: 200, cached: 3000, thoughts: 100, tool: 0, total: 5300 },
          },
        ],
      }),
    );

    const records = await parseGeminiUsage({ baseDir, now: NOW });
    const today = pick(records, "gemini-3-flash-preview", "today");
    assert.ok(today);
    assert.equal(today.provider, "gemini");
    assert.equal(today.source, tildePath(baseDir));
    assert.equal(today.id, "gemini:gemini-3-flash-preview:today:measured_tokens");
    assert.equal(today.inputTokens, 6020); // (10000 - 4000) + 20 tool
    assert.equal(today.outputTokens, 150); // 100 + 50 thoughts
    assert.equal(today.cacheTokens, 4000);
    assert.equal(today.requests, 1);
    assert.equal(records.find((r) => r.window === "today" && r.metricType === "estimated_cost").costUSD,
      (6020 * 0.5 + 150 * 3 + 4000 * 0.05) / 1e6);

    const seven = pick(records, "gemini-3-flash-preview", "7d");
    assert.ok(seven);
    assert.equal(seven.inputTokens, 6020 + 2000);
    assert.equal(seven.outputTokens, 150 + 300);
    assert.equal(seven.cacheTokens, 4000 + 3000);
    assert.equal(seven.requests, 2);

    // The 2026-10-01 turn is outside 30d and must not leak in.
    const thirty = pick(records, "gemini-3-flash-preview", "30d");
    assert.equal(thirty.requests, 2);
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("parses Antigravity and Antigravity CLI transcripts and ignores transcript_full.jsonl", async () => {
  const baseDir = await mkdtemp(join(tmpdir(), "omt-gemini-agy-"));
  try {
    const logs1 = join(baseDir, "antigravity", "brain", "conv-1", ".system_generated", "logs");
    const logs2 = join(baseDir, "antigravity-cli", "brain", "conv-2", ".system_generated", "logs");
    await mkdir(logs1, { recursive: true });
    await mkdir(logs2, { recursive: true });

    const transcript1 = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: "2026-11-23T09:00:00Z" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-23T09:00:05Z",
        model: "gemini-4-neon-high",
        input_tokens: 3000,
        cache_read_tokens: 30000,
        output_tokens: 400,
      }),
      // Duplicate step_index with updated numbers -> dedup keeps latest
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-23T09:00:05Z",
        model: "gemini-4-neon-high",
        input_tokens: 3200,
        cache_read_tokens: 30000,
        output_tokens: 450,
      }),
      // Missing model -> "unknown"
      JSON.stringify({
        step_index: 2,
        type: "CHECKPOINT",
        created_at: "2026-11-20T09:00:00Z",
        input_tokens: 1000,
        cache_read_tokens: 5000,
        output_tokens: 200,
      }),
    ].join("\n");

    await writeFile(join(logs1, "transcript.jsonl"), transcript1);
    // Must be ignored so turns are never double-counted.
    await writeFile(join(logs1, "transcript_full.jsonl"), transcript1);

    await writeFile(
      join(logs2, "transcript.jsonl"),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-23T10:00:00Z",
        model: "gemini-4-neon-high",
        input_tokens: 800,
        cache_read_tokens: 10000,
        output_tokens: 150,
      }) + "\n",
    );

    const records = await parseGeminiUsage({ baseDir, now: NOW });
    const neonToday = pick(records, "gemini-4-neon-high", "today");
    assert.ok(neonToday);
    assert.equal(neonToday.inputTokens, 4000);
    assert.equal(neonToday.outputTokens, 600);
    assert.equal(neonToday.cacheTokens, 40000);
    assert.equal(neonToday.requests, 2);
    const costs = records.filter((r) => r.metricType === "estimated_cost");
    assert.equal(costs.find((r) => r.window === "today").costUSD, 0.027);
    assert.ok(!costs.some((r) => r.model === "unknown"));

    const unknown7d = pick(records, "unknown", "7d");
    assert.ok(unknown7d);
    assert.equal(unknown7d.inputTokens, 1000);
    assert.equal(unknown7d.cacheTokens, 5000);
    assert.equal(unknown7d.outputTokens, 200);
    assert.equal(unknown7d.requests, 1);
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("missing ~/.gemini directory returns []", async () => {
  assert.deepEqual(await parseGeminiUsage({ baseDir: "/no/such/gemini", now: NOW }), []);
});
