process.env.TZ = "UTC";

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mapDeepSeekUsage,
  mapDeepSeekSummary,
  monthsForWindow,
  usageQueryParams,
  fetchDeepSeekUsage,
  DEEPSEEK_LOGIN_URL,
} from "../deepseek-usage.js";

const NOW = new Date("2026-05-26T12:00:00.000Z");

// Shape captured from platform.deepseek.com/api/v0/usage/amount (2026-05-26).
const sample = {
  code: 0,
  data: {
    biz_code: 0,
    biz_data: {
      total: [
        {
          model: "deepseek-v4-pro",
          usage: [
            { type: "REQUEST", amount: "310" },
            { type: "RESPONSE_TOKEN", amount: "12000000" },
            { type: "PROMPT_CACHE_MISS_TOKEN", amount: "18000000" },
            { type: "PROMPT_CACHE_HIT_TOKEN", amount: "11065434" },
          ],
        },
      ],
      days: [
        {
          date: "2026-05-26",
          data: [
            {
              model: "deepseek-v4-pro",
              usage: [
                { type: "REQUEST", amount: "12" },
                { type: "RESPONSE_TOKEN", amount: "345678" },
                { type: "PROMPT_CACHE_MISS_TOKEN", amount: "456789" },
                { type: "PROMPT_CACHE_HIT_TOKEN", amount: "567890" },
              ],
            },
          ],
        },
        {
          date: "2026-05-10",
          data: [
            {
              model: "deepseek-v4-pro",
              usage: [
                { type: "REQUEST", amount: "5" },
                { type: "RESPONSE_TOKEN", amount: "1000" },
                { type: "PROMPT_CACHE_MISS_TOKEN", amount: "2000" },
                { type: "PROMPT_CACHE_HIT_TOKEN", amount: "3000" },
              ],
            },
          ],
        },
      ],
    },
  },
};

function pick(records, model, window) {
  return records.find((r) => r.model === model && r.window === window);
}

test("maps days[] usage to measured_tokens with correct token mapping", () => {
  const today = pick(mapDeepSeekUsage(sample, NOW), "deepseek-v4-pro", "today");
  assert.ok(today);
  assert.equal(today.provider, "deepseek");
  assert.equal(today.requests, 12);
  assert.equal(today.outputTokens, 345678); // RESPONSE_TOKEN
  assert.equal(today.inputTokens, 456789); // PROMPT_CACHE_MISS_TOKEN
  assert.equal(today.cacheTokens, 567890); // PROMPT_CACHE_HIT_TOKEN
  assert.equal(today.id, "deepseek:deepseek-v4-pro:today:measured_tokens");
});

test("windows aggregate by date: 30d includes the 2026-05-10 day, 7d/today don't", () => {
  const recs = mapDeepSeekUsage(sample, NOW);
  // today/7d: only the 2026-05-26 day
  assert.equal(pick(recs, "deepseek-v4-pro", "7d").requests, 12);
  // 30d: 2026-05-26 (12) + 2026-05-10 (5) = 17
  assert.equal(pick(recs, "deepseek-v4-pro", "30d").requests, 17);
  assert.equal(pick(recs, "deepseek-v4-pro", "30d").outputTokens, 345678 + 1000);
});

test("amount strings are coerced to numbers", () => {
  const t = pick(mapDeepSeekUsage(sample, NOW), "deepseek-v4-pro", "today");
  assert.equal(typeof t.requests, "number");
  assert.equal(typeof t.outputTokens, "number");
});

test("bad / empty input yields []", () => {
  assert.deepEqual(mapDeepSeekUsage(null, NOW), []);
  assert.deepEqual(mapDeepSeekUsage({}, NOW), []);
  assert.deepEqual(mapDeepSeekUsage({ data: { biz_data: { days: [] } } }, NOW), []);
});

test("monthsForWindow covers both months when 30d crosses a month or year boundary", () => {
  assert.deepEqual(monthsForWindow(new Date("2026-05-30T12:00:00.000Z")), [{ month: 5, year: 2026 }]);
  assert.deepEqual(monthsForWindow(new Date("2026-05-26T12:00:00.000Z")), [
    { month: 4, year: 2026 },
    { month: 5, year: 2026 },
  ]);
  assert.deepEqual(monthsForWindow(new Date("2026-01-05T12:00:00.000Z")), [
    { month: 12, year: 2025 },
    { month: 1, year: 2026 },
  ]);
});

test("fetchDeepSeekUsage resolves immediately when tab is already complete and cleans up tab", async () => {
  let removedId = null;
  let passedArgs = null;
  const res = await fetchDeepSeekUsage(NOW, {
    createTab: async () => ({ id: 42, status: "complete" }),
    getTab: async () => ({ id: 42, status: "complete" }),
    removeTab: async (id) => { removedId = id; },
    onUpdated: { addListener() {}, removeListener() {} },
    executeScript: async (tabId, _fn, args) => {
      assert.equal(tabId, 42);
      passedArgs = args;
      return [{
        result: {
          json: sample,
          summary: {
            code: 0,
            data: {
              biz_code: 0,
              biz_data: {
                normal_wallets: [{ currency: "CNY", balance: "100.50" }],
                bonus_wallets: [{ currency: "CNY", balance: "9.50" }],
              },
            },
          },
        },
      }];
    },
  });
  assert.equal(removedId, 42);
  assert.deepEqual(passedArgs[0], usageQueryParams(NOW));
  assert.deepEqual(passedArgs[1], [{ month: 4, year: 2026 }, { month: 5, year: 2026 }]);
  assert.equal(res.status, "ok");
  assert.equal(pick(res.records, "deepseek-v4-pro", "today").requests, 12);
  const bal = res.records.find((r) => r.metricType === "balance");
  assert.ok(bal);
  assert.equal(bal.currency, "CNY");
  assert.equal(bal.balance, 110);
});

test("maps current /api/v0/usage/by_api_key/amount series[] across multiple API keys", () => {
  const newPayload = {
    code: 0,
    data: {
      biz_code: 0,
      biz_data: {
        series: [
          {
            api_key: { tracking_id: "k1" },
            model: "deepseek-chat",
            buckets: [
              {
                time: "2026-05-26",
                usage: {
                  REQUEST: 5,
                  RESPONSE_TOKEN: 1000,
                  PROMPT_CACHE_MISS_TOKEN: 2000,
                  PROMPT_CACHE_HIT_TOKEN: 3000,
                },
              },
              {
                // Unix seconds for 2026-05-10T00:00:00Z
                time: 1778371200,
                usage: {
                  REQUEST: 2,
                  RESPONSE_TOKEN: 100,
                  PROMPT_CACHE_MISS_TOKEN: 200,
                  PROMPT_CACHE_HIT_TOKEN: 300,
                },
              },
            ],
          },
          {
            api_key: { tracking_id: "k2" },
            model: "deepseek-chat",
            buckets: [
              {
                time: "2026-05-26",
                usage: {
                  REQUEST: 3,
                  RESPONSE_TOKEN: 500,
                  PROMPT_CACHE_MISS_TOKEN: 400,
                  PROMPT_CACHE_HIT_TOKEN: 600,
                },
              },
            ],
          },
        ],
      },
    },
  };
  const recs = mapDeepSeekUsage(newPayload, NOW);
  const today = pick(recs, "deepseek-chat", "today");
  assert.ok(today);
  assert.equal(today.requests, 8);
  assert.equal(today.inputTokens, 2400);
  assert.equal(today.outputTokens, 1500);
  assert.equal(today.cacheTokens, 3600);
  assert.equal(today.source, "platform.deepseek.com/api/v0/usage/by_api_key/amount");

  const thirty = pick(recs, "deepseek-chat", "30d");
  assert.equal(thirty.requests, 10);
  assert.equal(thirty.inputTokens, 2600);
});

test("mapDeepSeekSummary sums normal and bonus wallets per currency", () => {
  const recs = mapDeepSeekSummary(
    {
      data: {
        biz_data: {
          normal_wallets: [
            { currency: "CNY", balance: "50.25" },
            { currency: "USD", balance: "5.00" },
          ],
          bonus_wallets: [{ currency: "CNY", balance: "10.00" }],
        },
      },
    },
    NOW,
  );
  assert.equal(recs.length, 2);
  assert.equal(recs.find((r) => r.currency === "CNY").balance, 60.25);
  assert.equal(recs.find((r) => r.currency === "USD").balance, 5);
});

test("fetchDeepSeekUsage reports needs_login and closes tab when signed out", async () => {
  let removedId = null;
  const res = await fetchDeepSeekUsage(NOW, {
    createTab: async () => ({ id: 7, status: "complete" }),
    getTab: async () => ({ id: 7, status: "complete" }),
    removeTab: async (id) => { removedId = id; },
    onUpdated: { addListener() {}, removeListener() {} },
    executeScript: async () => [{ result: { needsLogin: true } }],
  });
  assert.equal(removedId, 7);
  assert.deepEqual(res, { status: "needs_login", records: [], loginUrl: DEEPSEEK_LOGIN_URL });
});

test("fetchDeepSeekUsage reuses an already-open platform.deepseek.com tab without closing it", async () => {
  let created = false;
  let removed = false;
  const res = await fetchDeepSeekUsage(NOW, {
    queryTabs: async () => [{ id: 99, status: "complete", url: "https://platform.deepseek.com/usage" }],
    createTab: async () => { created = true; return { id: 100, status: "complete" }; },
    removeTab: async () => { removed = true; },
    executeScript: async (tabId) => {
      assert.equal(tabId, 99);
      return [{ result: { json: sample, summary: null } }];
    },
  });
  assert.equal(created, false);
  assert.equal(removed, false);
  assert.equal(res.status, "ok");
  assert.equal(pick(res.records, "deepseek-v4-pro", "today").requests, 12);
});
