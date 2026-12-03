import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeKeyringPayload, fetchGeminiQuota, mapGeminiQuota, scanOAuthCandidates } from "../gemini-quota.js";

const NOW = new Date("2026-11-23T11:05:00.000Z");

test("mapGeminiQuota picks the most constrained gemini-* bucket and skips 3p-* when gemini exists", () => {
  const records = mapGeminiQuota(
    {
      buckets: [
        { modelId: "claude-opus-5-5-high", remainingFraction: 0.5, resetTime: "2026-11-23T15:00:00Z" },
        { modelId: "gemini-2.5-pro", remainingFraction: 0.88, resetTime: "2026-11-23T11:50:55Z" },
        { modelId: "gemini-3-flash", remainingFraction: 0.72, resetTime: "2026-11-23T11:50:55Z" },
        { modelId: "tab_flash_lite_preview", remainingFraction: 1 },
      ],
    },
    {
      summaryJson: {
        groups: [
          {
            displayName: "Claude and GPT models",
            buckets: [
              { bucketId: "3p-weekly", window: "weekly", remainingFraction: 0.9, resetTime: "2026-11-26T10:00:00Z" },
            ],
          },
          {
            displayName: "Gemini models",
            buckets: [
              { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.65, resetTime: "2026-11-28T10:00:00Z" },
            ],
          },
        ],
      },
      planType: "Antigravity",
      updatedAt: NOW.toISOString(),
    },
  );

  assert.equal(records.length, 2);
  const five = records.find((r) => r.windowLabel === "5h");
  assert.ok(five);
  assert.equal(five.provider, "gemini");
  assert.equal(five.metricType, "quota_percent");
  assert.equal(five.usedPercent, 28); // 1 - 0.72
  assert.equal(five.resetsAt, "2026-11-23T11:50:55Z");
  assert.equal(five.planType, "Antigravity");

  const weekly = records.find((r) => r.windowLabel === "Weekly");
  assert.ok(weekly);
  assert.equal(weekly.usedPercent, 35); // 1 - 0.65
});

function syntheticOAuthPair() {
  // Built dynamically so synthetic test fixtures do not trigger static secret scanners.
  return {
    fakeId: ["123456789012", "-", "a".repeat(32), ".apps.googleusercontent.com"].join(""),
    fakeSec: ["GOCSPX", "-", "0".repeat(28)].join(""),
  };
}

test("scanOAuthCandidates extracts Google OAuth client_id and 28-char GOCSPX secret with offsets", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omt-gemini-scan-"));
  try {
    const bin = join(dir, "fake-agy");
    const { fakeId, fakeSec } = syntheticOAuthPair();
    await writeFile(bin, `junkprefix${fakeId}middle${fakeSec}TRAILING_GO_STRING`);
    const res = await scanOAuthCandidates(bin);
    assert.equal(res.ids.length, 1);
    assert.equal(res.ids[0].value, fakeId);
    assert.equal(res.secrets.length, 1);
    assert.equal(res.secrets[0].value, fakeSec);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("fetchGeminiQuota refreshes expired token, writes back atomically, caches only offsets", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omt-gemini-refresh-"));
  try {
    const tokFile = join(dir, "jetski-standalone-oauth-token");
    const binFile = join(dir, "agy");
    const offsetsFile = join(dir, "offsets.json");
    const { fakeId, fakeSec } = syntheticOAuthPair();
    await writeFile(binFile, `xxx${fakeId}yyy${fakeSec}zzz`);
    await writeFile(
      tokFile,
      JSON.stringify({
        token: {
          access_token: "old-expired",
          refresh_token: "keep-me-refresh",
          expiry: "2026-11-23T09:00:00Z",
        },
        auth_method: "consumer",
        writer_id: "abc",
      }),
    );

    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url: String(url), auth: init?.headers?.Authorization });
      if (String(url).includes("oauth2.googleapis.com/token")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ access_token: "fresh-tok", expires_in: 3600 }),
        };
      }
      if (String(url).includes("loadCodeAssist")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ cloudaicompanionProject: "proj-1", currentTier: { name: "Antigravity" } }),
        };
      }
      if (String(url).includes("retrieveUserQuotaSummary")) {
        return { ok: true, status: 200, json: async () => ({ groups: [] }) };
      }
      if (String(url).includes("retrieveUserQuota")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            buckets: [{ modelId: "gemini-2.5-pro", remainingFraction: 0.874, resetTime: "2026-11-23T11:50:55Z" }],
          }),
        };
      }
      throw new Error(`unexpected url ${url}`);
    };

    const res = await fetchGeminiQuota({
      fetchImpl,
      tokenPaths: [tokFile],
      binPath: binFile,
      cachePath: offsetsFile,
      now: NOW,
    });
    assert.equal(res.status, "ok");
    assert.equal(res.records.length, 1);
    assert.equal(res.records[0].usedPercent, 12.6);

    // Token file keeps refresh_token + extra fields and updates access_token.
    const savedTok = JSON.parse(await readFile(tokFile, "utf8"));
    assert.equal(savedTok.token.access_token, "fresh-tok");
    assert.equal(savedTok.token.refresh_token, "keep-me-refresh");
    assert.equal(savedTok.writer_id, "abc");

    // Offsets cache contains only byte offsets, never secret strings.
    const rawOffsets = await readFile(offsetsFile, "utf8");
    assert.ok(!rawOffsets.includes("GOCSPX-"), "offsets cache must not store client_secret");
    assert.ok(!rawOffsets.includes(fakeId), "offsets cache must not store client_id");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("fetchGeminiQuota classifies missing token as needs_login and 500 as error", async () => {
  const missing = await fetchGeminiQuota({
    tokenPaths: ["/no/such/gemini-oauth-token"],
    readKeychain: () => null,
    now: NOW,
  });
  assert.deepEqual(missing, { status: "needs_login", records: [] });

  const dir = await mkdtemp(join(tmpdir(), "omt-gemini-err-"));
  try {
    const tokFile = join(dir, "tok.json");
    await writeFile(
      tokFile,
      JSON.stringify({
        token: { access_token: "still-valid", refresh_token: "r", expiry: "2026-11-23T13:00:00Z" },
      }),
    );
    const errRes = await fetchGeminiQuota({
      tokenPaths: [tokFile],
      readKeychain: () => null,
      now: NOW,
      fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    });
    assert.deepEqual(errRes, { status: "error", records: [] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("fetchGeminiQuota reads go-keyring-base64 Keychain payload when legacy file is absent", async () => {
  const payload = JSON.stringify({
    token: { access_token: "kc-tok", refresh_token: "kc-ref", expiry: "2026-11-23T13:00:00Z" },
  });
  const encoded = "go-keyring-base64:" + Buffer.from(payload, "utf8").toString("base64");
  assert.equal(decodeKeyringPayload(encoded), payload);

  const res = await fetchGeminiQuota({
    tokenPaths: ["/no/such/gemini-oauth-token"],
    readKeychain: () => decodeKeyringPayload(encoded),
    now: NOW,
    fetchImpl: async (url, init) => {
      assert.match(init.headers["User-Agent"], /^antigravity\/hub\/\d/);
      if (String(url).includes("loadCodeAssist")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            cloudaicompanionProject: "p1",
            currentTier: { name: "Antigravity" },
            paidTier: { name: "Google AI Ultra" },
          }),
        };
      }
      if (String(url).includes("retrieveUserQuotaSummary")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            groups: [
              {
                displayName: "Gemini Models",
                buckets: [
                  { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.91, resetTime: "2026-11-28T14:14:23Z" },
                  { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.83, resetTime: "2026-11-23T15:00:00Z" },
                ],
              },
              {
                displayName: "Claude and GPT models",
                buckets: [
                  { bucketId: "3p-weekly", window: "weekly", remainingFraction: 0.9, resetTime: "2026-11-26T10:43:51Z" },
                ],
              },
            ],
          }),
        };
      }
      throw new Error("fallback endpoint timed out");
    },
  });
  assert.equal(res.status, "ok");
  assert.equal(res.records.length, 2);
  assert.deepEqual(res.records.map((r) => [r.windowLabel, r.usedPercent, r.planType]), [
    ["5h", 17, "Google AI Ultra"],
    ["Weekly", 9, "Google AI Ultra"],
  ]);
});

test("a third-party or model-specific weekly bucket never substitutes for Gemini weekly", () => {
  const summaryJson = { groups: [{ buckets: [
    { bucketId: "3p-weekly", window: "weekly", remainingFraction: 0.1 },
    { bucketId: "gemini-argon-wtu-weekly", window: "weekly", remainingFraction: 0.3 },
  ] }] };
  assert.deepEqual(mapGeminiQuota({}, { summaryJson }), []);
  summaryJson.groups[0].buckets.push({ bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0 });
  const [weekly] = mapGeminiQuota({}, { summaryJson });
  assert.equal(weekly.windowLabel, "Weekly");
  assert.equal(weekly.usedPercent, 100);
});
