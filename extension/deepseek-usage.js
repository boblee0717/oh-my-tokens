// DeepSeek platform web connector: platform.deepseek.com authenticates via an
// Authorization Bearer web token in localStorage ("userToken"), not cookies. We reuse an
// already-open platform.deepseek.com tab if present, or open a hidden tab, inject a
// self-contained script in that origin to call the dashboard APIs, return only aggregated
// usage + balance, and close any temporary tab we created. The token is never surfaced to
// the extension or stored.
//
// Needs: host_permissions https://platform.deepseek.com/*, and "scripting" + "tabs".
// Current endpoints (verified from platform.deepseek.com frontend bundle 2026-11):
//   GET /api/v0/usage/by_api_key/amount?start=<sec>&end=<sec>&tz=<tzSec>
//     → data.biz_data.series[] (per api_key + model), buckets[{ time, usage: {
//       REQUEST, RESPONSE_TOKEN, PROMPT_CACHE_MISS_TOKEN, PROMPT_CACHE_HIT_TOKEN } }]
//   GET /api/v0/users/get_user_summary
//     → data.biz_data.{ normal_wallets, bonus_wallets }[{ currency, balance }]
// Legacy endpoint (still supported in mapDeepSeekUsage for fallback / compatibility):
//   GET /api/v0/usage/amount?month=M&year=Y → data.biz_data.days[]

const USAGE_PAGE = "https://platform.deepseek.com/usage";
const DEEPSEEK_ORIGIN = "https://platform.deepseek.com";
const DAY_MS = 86400000;

export function monthsForWindow(now = new Date()) {
  const start = new Date(now.getTime() - 29 * DAY_MS);
  const first = { month: start.getMonth() + 1, year: start.getFullYear() };
  const last = { month: now.getMonth() + 1, year: now.getFullYear() };
  if (first.year === last.year && first.month === last.month) return [last];
  return [first, last];
}

// Compute { startSec, endSec, tzSec } matching platform.deepseek.com's last30Days query:
// startSec = local midnight 29 days ago, endSec = tomorrow's local midnight, tzSec = whole-hour offset.
export function usageQueryParams(now = new Date()) {
  const rawTzSec = -now.getTimezoneOffset() * 60;
  const tzSec = 3600 * Math.floor(rawTzSec / 3600);
  const localMidnightToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const endSec = Math.floor(localMidnightToday.getTime() / 1000) + 86400;
  const startSec = endSec - 30 * 86400;
  return { startSec, endSec, tzSec };
}

function defaultBrowserDeps() {
  if (typeof chrome === "undefined" || !chrome.tabs?.create || !chrome.scripting?.executeScript) {
    return null;
  }
  return {
    queryTabs: chrome.tabs?.query ? () => chrome.tabs.query({ url: `${DEEPSEEK_ORIGIN}/*` }) : null,
    createTab: () => chrome.tabs.create({ url: USAGE_PAGE, active: false }),
    getTab: chrome.tabs?.get ? (tabId) => chrome.tabs.get(tabId) : null,
    removeTab: (tabId) => chrome.tabs.remove(tabId),
    onUpdated: chrome.tabs?.onUpdated ?? null,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    executeScript: (tabId, func, args) =>
      chrome.scripting.executeScript({ target: { tabId }, func, args }),
  };
}

function isDeepSeekUrl(url) {
  return typeof url === "string" && url.startsWith(DEEPSEEK_ORIGIN);
}

function isTabReady(tab) {
  // Guard against newly-created tabs reporting status:"complete" while still on about:blank.
  if (!tab || tab.status !== "complete") return false;
  if (tab.url != null && tab.url !== "") return isDeepSeekUrl(tab.url);
  return true;
}

function waitForTabComplete(tabId, initialTab, deps, timeoutMs = 10000) {
  if (isTabReady(initialTab)) return Promise.resolve();
  if (!deps.onUpdated) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      deps.onUpdated.removeListener(listener);
      fn(arg);
    };
    const timer = setTimeout(() => done(reject, new Error("deepseek tab load timeout")), timeoutMs);
    const check = (t) => {
      if (isTabReady(t)) done(resolve);
    };
    const listener = (id, info, tab) => {
      if (id !== tabId) return;
      if (tab && isTabReady(tab)) {
        done(resolve);
        return;
      }
      if (info.status === "complete") {
        if (deps.getTab) {
          Promise.resolve(deps.getTab(tabId)).then(check).catch(() => done(resolve));
        } else {
          done(resolve);
        }
      }
    };
    deps.onUpdated.addListener(listener);
    if (deps.getTab) {
      Promise.resolve(deps.getTab(tabId)).then(check).catch(() => {});
    }
  });
}

// Runs INSIDE the platform.deepseek.com page (isolated world: shares origin + localStorage).
// Self-contained — no outer references. Reads localStorage "userToken" only in-page,
// never persists or returns it. Calls the new by_api_key/amount + get_user_summary
// endpoints (falling back to legacy usage/amount if needed).
async function fetchUsageInPage(query, months) {
  if (typeof location !== "undefined" && location.origin !== "https://platform.deepseek.com") {
    return { wrongOrigin: true, diag: { origin: location.origin } };
  }

  let token = null;
  try {
    const raw = localStorage.getItem("userToken");
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (typeof parsed === "string") token = parsed.trim();
        else if (typeof parsed?.value === "string") token = parsed.value.trim();
        else if (typeof parsed?.value?.token === "string") token = parsed.value.token.trim();
        else if (typeof parsed?.token === "string") token = parsed.token.trim();
      } catch {
        token = raw.trim() || null;
      }
    }
  } catch {
    token = null;
  }
  if (!token) return { needsLogin: true, diag: { hasToken: false } };

  const headers = {
    Accept: "application/json",
    Authorization: `Bearer ${token}`,
    "x-client-platform": "web",
    "x-client-version": "1.0.1",
    "x-client-bundle-id": "com.deepseek.chat",
    "x-client-locale": (typeof navigator !== "undefined" && navigator.language) || "en-US",
    "x-client-timezone-offset": String(-new Date().getTimezoneOffset() * 60),
  };
  const isAuthErr = (status, json) => {
    if (status === 401 || status === 403) return true;
    const code = json?.code;
    const biz = json?.data?.biz_code;
    return (
      code === 401 ||
      code === 403 ||
      code === 40002 ||
      code === 40003 ||
      biz === 401 ||
      biz === 403 ||
      biz === 40002 ||
      biz === 40003
    );
  };
  const getJson = async (url) => {
    const signal =
      typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(8000)
        : undefined;
    const r = await fetch(url, { headers, credentials: "include", signal });
    if (r.status === 401 || r.status === 403) return { needsLogin: true, status: r.status };
    if (!r.ok) return { error: true, status: r.status };
    const json = await r.json();
    if (isAuthErr(r.status, json)) {
      return { needsLogin: true, status: r.status, code: json?.code, bizCode: json?.data?.biz_code };
    }
    if ((json?.code != null && json.code !== 0) || (json?.data?.biz_code != null && json.data.biz_code !== 0)) {
      return { error: true, status: r.status, code: json?.code, bizCode: json?.data?.biz_code };
    }
    return { ok: true, status: r.status, json };
  };

  let usageJson = null;
  let summaryJson = null;
  let anyOk = false;
  const diag = { hasToken: true };

  // 1. Account summary / wallet balances (works even when 30d token usage is zero).
  try {
    const s = await getJson("/api/v0/users/get_user_summary");
    diag.summaryStatus = s.status ?? 0;
    if (s.code != null) diag.summaryCode = s.code;
    if (s.bizCode != null) diag.summaryBizCode = s.bizCode;
    if (s.needsLogin) return { needsLogin: true, diag };
    if (s.ok) {
      summaryJson = s.json;
      anyOk = true;
    }
  } catch (e) {
    diag.summaryErr = String(e?.name || "err");
  }

  // 2. Current per-API-key / per-model usage endpoint.
  try {
    const u = await getJson(
      `/api/v0/usage/by_api_key/amount?start=${query.startSec}&end=${query.endSec}&tz=${query.tzSec}`,
    );
    diag.usageStatus = u.status ?? 0;
    if (u.code != null) diag.usageCode = u.code;
    if (u.bizCode != null) diag.usageBizCode = u.bizCode;
    if (u.needsLogin) return { needsLogin: true, diag };
    if (u.ok) {
      usageJson = u.json;
      anyOk = true;
    }
  } catch (e) {
    diag.usageErr = String(e?.name || "err");
  }

  // 3. Fallback to legacy monthly endpoint if by_api_key/amount failed.
  if (!usageJson && Array.isArray(months)) {
    const byDate = new Map();
    let legacyOk = 0;
    for (const m of months) {
      try {
        const u = await getJson(`/api/v0/usage/amount?month=${m.month}&year=${m.year}`);
        if (u.needsLogin) return { needsLogin: true, diag };
        if (!u.ok) continue;
        legacyOk++;
        const days = u.json?.data?.biz_data?.days;
        if (Array.isArray(days)) {
          for (const day of days) if (day?.date) byDate.set(day.date, day);
        }
      } catch {}
    }
    if (legacyOk > 0) {
      usageJson = { data: { biz_data: { days: [...byDate.values()] } } };
      anyOk = true;
    }
  }

  if (!anyOk) return { error: true, diag };
  return { json: usageJson, summary: summaryJson, diag };
}

function ymd(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function numAmount(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function bucketTimeToYmd(t) {
  if (typeof t === "string") {
    const trimmed = t.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    if (/^\d{4}-\d{2}-\d{2}[T ]/.test(trimmed)) return trimmed.slice(0, 10);
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return ymd(new Date(n > 1e12 ? n : n * 1000));
    }
    const ms = Date.parse(trimmed);
    return Number.isNaN(ms) ? null : ymd(new Date(ms));
  }
  if (typeof t === "number" && Number.isFinite(t)) {
    return ymd(new Date(t > 1e12 ? t : t * 1000));
  }
  return null;
}

// Map /api/v0/users/get_user_summary wallets into balance UsageRecords (one per currency).
export function mapDeepSeekSummary(json, now = new Date()) {
  const biz = json?.data?.biz_data;
  if (!biz || typeof biz !== "object") return [];
  const wallets = [
    ...(Array.isArray(biz.normal_wallets) ? biz.normal_wallets : []),
    ...(Array.isArray(biz.bonus_wallets) ? biz.bonus_wallets : []),
  ];
  if (!wallets.length) return [];

  const totals = new Map();
  for (const w of wallets) {
    const ccy = typeof w?.currency === "string" ? w.currency.trim().toUpperCase() : "";
    const bal = Number.parseFloat(String(w?.balance ?? ""));
    if (!ccy || !Number.isFinite(bal)) continue;
    totals.set(ccy, (totals.get(ccy) ?? 0) + bal);
  }

  const updatedAt = now.toISOString();
  const out = [];
  for (const [currency, balance] of totals) {
    out.push({
      id: `deepseek::today:balance:${currency.toLowerCase()}`,
      provider: "deepseek",
      model: null,
      metricType: "balance",
      source: "platform.deepseek.com/api/v0/users/get_user_summary",
      window: "today",
      inputTokens: 0,
      outputTokens: 0,
      cacheTokens: 0,
      requests: 0,
      costUSD: null,
      balance: Math.round(balance * 10000) / 10000,
      currency,
      updatedAt,
      confidence: "high",
      warnings: ["balance is a point-in-time figure, not a usage total"],
    });
  }
  return out;
}

// Map usage JSON → measured_tokens UsageRecords across today / 7d / 30d per model.
// Supports both:
//   - current /api/v0/usage/by_api_key/amount → data.biz_data.series[]
//   - legacy  /api/v0/usage/amount            → data.biz_data.days[]
export function mapDeepSeekUsage(json, now = new Date()) {
  const biz = json?.data?.biz_data;
  if (!biz || typeof biz !== "object") return [];

  const cutoff = {
    today: ymd(now),
    "7d": ymd(new Date(now.getTime() - 6 * DAY_MS)),
    "30d": ymd(new Date(now.getTime() - 29 * DAY_MS)),
  };

  // Normalize either shape into flat { date, model, req, resp, miss, hit } rows.
  const rows = [];
  if (Array.isArray(biz.series)) {
    for (const s of biz.series) {
      const model = s?.model || "deepseek";
      for (const b of s?.buckets ?? []) {
        const date = bucketTimeToYmd(b?.time);
        if (!date) continue;
        const u = b?.usage ?? {};
        const req = numAmount(u.REQUEST ?? u.request);
        const resp = numAmount(u.RESPONSE_TOKEN ?? u.responseToken);
        const miss = numAmount(u.PROMPT_CACHE_MISS_TOKEN ?? u.promptCacheMissToken);
        const hit = numAmount(u.PROMPT_CACHE_HIT_TOKEN ?? u.promptCacheHitToken);
        if (!req && !resp && !miss && !hit) continue;
        rows.push({ date, model, req, resp, miss, hit });
      }
    }
  } else if (Array.isArray(biz.days)) {
    const dedup = new Map();
    for (const day of biz.days) if (day?.date) dedup.set(day.date, day);
    for (const day of dedup.values()) {
      for (const entry of day.data ?? []) {
        const model = entry.model || "deepseek";
        let req = 0, resp = 0, miss = 0, hit = 0;
        for (const u of entry.usage ?? []) {
          const amt = numAmount(u.amount);
          if (u.type === "REQUEST") req += amt;
          else if (u.type === "RESPONSE_TOKEN") resp += amt;
          else if (u.type === "PROMPT_CACHE_MISS_TOKEN") miss += amt;
          else if (u.type === "PROMPT_CACHE_HIT_TOKEN") hit += amt;
        }
        if (!req && !resp && !miss && !hit) continue;
        rows.push({ date: day.date, model, req, resp, miss, hit });
      }
    }
  } else {
    return [];
  }

  const records = [];
  const updatedAt = now.toISOString();
  const source = Array.isArray(biz.series)
    ? "platform.deepseek.com/api/v0/usage/by_api_key/amount"
    : "platform.deepseek.com/api/v0/usage";

  for (const window of ["today", "7d", "30d"]) {
    const min = cutoff[window];
    const byModel = new Map();
    for (const row of rows) {
      if (row.date < min) continue;
      const a = byModel.get(row.model) ?? { req: 0, resp: 0, miss: 0, hit: 0 };
      a.req += row.req;
      a.resp += row.resp;
      a.miss += row.miss;
      a.hit += row.hit;
      byModel.set(row.model, a);
    }
    for (const [model, a] of byModel) {
      if (!a.req && !a.resp && !a.miss && !a.hit) continue;
      records.push({
        id: `deepseek:${model}:${window}:measured_tokens`,
        provider: "deepseek",
        model,
        metricType: "measured_tokens",
        source,
        window,
        inputTokens: a.miss,
        outputTokens: a.resp,
        cacheTokens: a.hit,
        requests: a.req,
        costUSD: null,
        balance: null,
        currency: null,
        updatedAt,
        confidence: "high",
        warnings: [],
      });
    }
  }
  return records;
}

export const DEEPSEEK_LOGIN_URL = USAGE_PAGE;

// Returns { status, records, loginUrl, diag } — same contract as fetchClaudeQuota.
// "needs_login" when the page has no web token or the API rejects it (401/403).
export async function fetchDeepSeekUsage(now = new Date(), deps = defaultBrowserDeps()) {
  if (!deps) {
    return { status: "error", records: [], diag: { reason: "no_browser_deps" } };
  }
  let createdTabId = null;
  try {
    let tab = null;
    if (deps.queryTabs) {
      try {
        const existing = await deps.queryTabs();
        tab = (existing || []).find((t) => t?.id != null && isTabReady(t)) || null;
      } catch {}
    }
    if (!tab) {
      tab = await deps.createTab();
      createdTabId = tab?.id ?? null;
      if (createdTabId == null) return { status: "error", records: [], diag: { reason: "tab_create_failed" } };
      await waitForTabComplete(createdTabId, tab, deps);
    }

    const args = [usageQueryParams(now), monthsForWindow(now)];
    let out = null;
    const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const [res] = await deps.executeScript(tab.id, fetchUsageInPage, args);
        out = res?.result ?? null;
        if (out && !out.wrongOrigin) break;
      } catch (e) {
        out = { error: true, diag: { execErr: String(e?.message || e).slice(0, 80) } };
      }
      await sleep(300);
    }

    if (out?.needsLogin) {
      return {
        status: "needs_login",
        records: [],
        loginUrl: DEEPSEEK_LOGIN_URL,
        ...(out.diag ? { diag: out.diag } : {}),
      };
    }
    if (!out || out.error || out.wrongOrigin) {
      return {
        status: "error",
        records: [],
        ...(out?.diag ? { diag: out.diag } : { diag: { reason: "empty_result" } }),
      };
    }
    const records = [
      ...mapDeepSeekUsage(out.json, now),
      ...mapDeepSeekSummary(out.summary, now),
    ];
    return { status: "ok", records, diag: { ...(out.diag || {}), mappedCount: records.length } };
  } catch (e) {
    return { status: "error", records: [], diag: { catchErr: String(e?.message || e).slice(0, 80) } };
  } finally {
    if (createdTabId != null) {
      try {
        await deps.removeTab(createdTabId);
      } catch {}
    }
  }
}
