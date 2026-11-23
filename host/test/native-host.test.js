import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const hostPath = join(repoRoot, "host", "native-host.js");

function frame(message) {
  const json = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(json.length, 0);
  return Buffer.concat([header, json]);
}

async function runNativeHost(message, env = {}, prepareHome, inspectHome) {
  const home = await mkdtemp(join(tmpdir(), "oh-my-tokens-home-"));
  if (prepareHome) await prepareHome(home);
  const child = spawn(process.execPath, [hostPath], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      GEMINI_HOME: join(home, ".gemini"),
      DEEPSEEK_API_KEY: "",
      TZ: "UTC",
      ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const stdout = [];
  const stderr = [];
  child.stdout.on("data", (chunk) => stdout.push(chunk));
  child.stderr.on("data", (chunk) => stderr.push(chunk));
  child.stdin.end(frame(message));

  let timeout;
  try {
    const exit = await Promise.race([
      new Promise((resolve) => {
        child.on("exit", (code, signal) => resolve({ code, signal }));
      }),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("native host did not exit")), 5000);
      }),
    ]);
    clearTimeout(timeout);
    assert.equal(exit.code, 0, Buffer.concat(stderr).toString("utf8"));
    assert.equal(exit.signal, null);

    const raw = Buffer.concat(stdout);
    assert.ok(raw.length >= 4);
    const length = raw.readUInt32LE(0);
    assert.equal(raw.length, 4 + length);
    if (inspectHome) await inspectHome(home);
    return JSON.parse(raw.subarray(4).toString("utf8"));
  } finally {
    clearTimeout(timeout);
    child.kill("SIGKILL");
    await rm(home, { recursive: true, force: true });
  }
}

test("browser Fable usage reaches the menu cache without access to Chrome cookies", async () => {
  const usage = { provider: "cursor", model: "claude-fable-5-1-thinking-high", metricType: "measured_tokens",
    window: "today", inputTokens: 12, outputTokens: 34, cacheTokens: 56, requests: 1, updatedAt: new Date().toISOString() };
  const response = await runNativeHost({ type: "saveUsage", records: [usage,
    { provider: "cursor", metricType: "quota_percent" }, { provider: "codex", metricType: "measured_tokens" }] }, {},
    async (home) => {
      await mkdir(join(home, ".oh-my-tokens"));
      await writeFile(join(home, ".oh-my-tokens", "usage-cache.json"), JSON.stringify({ records: [{ ...usage, model: "old" }] }));
    }, async (home) => {
      const cache = JSON.parse(await readFile(join(home, ".oh-my-tokens", "usage-cache.json"), "utf8"));
      assert.deepEqual(cache.records, [usage]);
      assert.ok(Date.parse(cache.savedAt));
    });
  assert.deepEqual(response, { ok: true, saved: 1 });
});

test("saveUsage merges DeepSeek tokens and balance without wiping Cursor cache", async () => {
  const cursorRec = {
    provider: "cursor",
    model: "claude-opus-5-5",
    metricType: "measured_tokens",
    window: "today",
    inputTokens: 100,
    outputTokens: 50,
    cacheTokens: 0,
    requests: 1,
    updatedAt: new Date().toISOString(),
  };
  const dsTok = {
    provider: "deepseek",
    model: "deepseek-chat",
    metricType: "measured_tokens",
    window: "today",
    inputTokens: 200,
    outputTokens: 80,
    cacheTokens: 40,
    requests: 2,
    updatedAt: new Date().toISOString(),
  };
  const dsBal = {
    provider: "deepseek",
    model: null,
    metricType: "balance",
    window: "today",
    balance: 42.5,
    currency: "CNY",
    updatedAt: new Date().toISOString(),
  };

  // First push DeepSeek tokens alongside existing Cursor + DeepSeek balance in cache.
  const res = await runNativeHost(
    { type: "saveUsage", records: [dsTok] },
    {},
    async (home) => {
      await mkdir(join(home, ".oh-my-tokens"));
      await writeFile(
        join(home, ".oh-my-tokens", "usage-cache.json"),
        JSON.stringify({ records: [cursorRec, dsBal] }),
      );
    },
    async (home) => {
      const cache = JSON.parse(await readFile(join(home, ".oh-my-tokens", "usage-cache.json"), "utf8"));
      assert.deepEqual(cache.records, [cursorRec, dsBal, dsTok]);
    },
  );
  assert.deepEqual(res, { ok: true, saved: 1 });
});

test("empty browser usage does not wipe the last successful snapshot", async () => {
  const cache = { records: [{ provider: "cursor", metricType: "measured_tokens", inputTokens: 123 }] };
  const response = await runNativeHost({ type: "saveUsage", records: [] }, {}, async (home) => {
    await mkdir(join(home, ".oh-my-tokens"));
    await writeFile(join(home, ".oh-my-tokens", "usage-cache.json"), JSON.stringify(cache));
  }, async (home) => {
    assert.deepEqual(JSON.parse(await readFile(join(home, ".oh-my-tokens", "usage-cache.json"), "utf8")), cache);
  });
  assert.deepEqual(response, { ok: true, saved: 0 });
});

test("native host writes one framed response and exits cleanly", async () => {
  const home = await mkdtemp(join(tmpdir(), "oh-my-tokens-home-"));
  const child = spawn(process.execPath, [hostPath], {
    cwd: repoRoot,
    env: {
      ...process.env,
      // os.homedir() reads HOME on macOS/Linux but USERPROFILE on Windows; set both so
      // the host is isolated from the developer's real ~/.claude logs on every platform.
      HOME: home,
      USERPROFILE: home,
      TRAE_CLI_HOME: join(home, ".trae", "cli"),
      TRAE_HOME: join(home, ".trae"),
      GEMINI_HOME: join(home, ".gemini"),
      DEEPSEEK_API_KEY: "",
      TZ: "UTC",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const stdout = [];
  const stderr = [];
  child.stdout.on("data", (chunk) => stdout.push(chunk));
  child.stderr.on("data", (chunk) => stderr.push(chunk));

  child.stdin.end(frame({ type: "getUsage" }));

  let timeout;
  try {
    const exit = await Promise.race([
      new Promise((resolve) => {
        child.on("exit", (code, signal) => resolve({ code, signal }));
      }),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("native host did not exit")), 5000);
      }),
    ]);
    clearTimeout(timeout);

    assert.equal(exit.code, 0, Buffer.concat(stderr).toString("utf8"));
    assert.equal(exit.signal, null);

    const raw = Buffer.concat(stdout);
    assert.ok(raw.length >= 4);
    const length = raw.readUInt32LE(0);
    assert.equal(raw.length, 4 + length);

    const report = JSON.parse(raw.subarray(4).toString("utf8"));
    assert.equal(report.hostVersion, "0.0.0-m5");
    assert.deepEqual(report.records, []);
    assert.deepEqual(report.errors, []);
  } finally {
    clearTimeout(timeout);
    child.kill("SIGKILL");
    await rm(home, { recursive: true, force: true });
  }
});

test("native host routes checkUpdate requests", async () => {
  const msg = await runNativeHost(
    { type: "checkUpdate" },
    { OMT_SOURCE_ROOT: join(tmpdir(), "oh-my-tokens-missing-source") },
  );

  assert.equal(msg.ok, true);
  assert.equal(msg.update.status, "not_git_repo");
  assert.equal(msg.update.canApply, false);
});

test("native host routes applyUpdate requests", async () => {
  const msg = await runNativeHost(
    { type: "applyUpdate" },
    { OMT_SOURCE_ROOT: join(tmpdir(), "oh-my-tokens-missing-source") },
  );

  assert.equal(msg.ok, false);
  assert.equal(msg.update.status, "apply_failed");
  assert.match(msg.error, /not a git repository/i);
});

test("usage reports include update state when a source root is configured", async () => {
  const report = await runNativeHost(
    { type: "getUsage" },
    { OMT_SOURCE_ROOT: join(tmpdir(), "oh-my-tokens-missing-source") },
  );

  assert.equal(report.hostVersion, "0.0.0-m5");
  assert.equal(report.update.status, "not_git_repo");
  assert.equal(report.update.canApply, false);
});

test("native host emits an OpenRouter-priced cost record for gpt-5.6-sol", async () => {
  const report = await runNativeHost(
    { type: "getUsage" },
    {},
    async (home) => {
      const now = new Date().toISOString();
      const dir = join(home, ".codex", "sessions", "2026", "07", "10");
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "rollout-2026-07-10T09-00-00-eeee5555-0000-0000-0000-000000000005.jsonl"),
        [
          JSON.stringify({ timestamp: now, type: "session_meta", payload: { id: "eeee5555-0000-0000-0000-000000000005" } }),
          JSON.stringify({ timestamp: now, type: "turn_context", payload: { model: "gpt-5.6-sol" } }),
          JSON.stringify({ timestamp: now, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 2_000_000, cached_input_tokens: 1_000_000, output_tokens: 1_000_000, reasoning_output_tokens: 0, total_tokens: 3_000_000 } } } }),
        ].join("\n"),
      );
    },
  );

  const cost = report.records.find(
    (r) => r.provider === "codex" && r.model === "gpt-5.6-sol" && r.metricType === "estimated_cost",
  );
  assert.ok(cost, "expected a gpt-5.6-sol estimated_cost record");
  assert.equal(cost.costUSD, 35.5);
  assert.ok(cost.warnings.some((warning) => warning.includes("OpenRouter list price")));
});
