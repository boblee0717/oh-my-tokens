// Background service worker: keep login-gated quota and browser-sourced usage fresh
// without opening the popup. Claude.ai / Codex quota can only be fetched from inside
// the browser (Cloudflare blocks the standalone host), so on a timer we fetch them here
// and push them to the native host's cache — the macOS menu bar then stays current while
// Chrome is running. Cursor and DeepSeek also sync here so SwiftBar sees web tokens and
// Extension-Options balance even when macOS denies cookie access or no config.json exists.
import { fetchClaudeQuota } from "./claude-web.js";
import { fetchCodexQuota } from "./codex-web.js";
import { fetchCursorUsage } from "./cursor-web.js";
import { fetchDeepSeekUsage } from "./deepseek-usage.js";
import {
  saveQuotaToHost,
  saveUsageToHost,
  refreshDeepSeekBalanceInHost,
  logDiagToHost,
  DEFAULT_HOST_NAME,
} from "./usage-client.js";

const ALL_PROVIDERS = ["claude-code", "codex", "traex", "deepseek", "cursor", "kimi", "gemini"];
const ALARM = "omt-quota-refresh";
const PERIOD_MINUTES = 10;
// Avoid opening a background platform.deepseek.com tab every 10 minutes when signed out.
const DEEPSEEK_LOGIN_BACKOFF_MS = 6 * 3600 * 1000;
let deepseekLoginBackoffUntil = 0;

async function getSettings() {
  try {
    const s = await chrome.storage.local.get(["hostName", "enabledProviders", "deepseekApiKey"]);
    return {
      hostName: s.hostName || DEFAULT_HOST_NAME,
      enabled: Array.isArray(s.enabledProviders) ? s.enabledProviders : ALL_PROVIDERS,
      deepseekApiKey: typeof s.deepseekApiKey === "string" ? s.deepseekApiKey.trim() : "",
    };
  } catch {
    return { hostName: DEFAULT_HOST_NAME, enabled: ALL_PROVIDERS, deepseekApiKey: "" };
  }
}

// Fetch enabled providers; quota merges by provider, browser usage merges by provider/bucket.
async function refreshQuota() {
  const { hostName, enabled, deepseekApiKey } = await getSettings();
  const jobs = [];
  if (enabled.includes("claude-code")) jobs.push(fetchClaudeQuota());
  if (enabled.includes("codex")) jobs.push(fetchCodexQuota());
  if (enabled.includes("cursor")) jobs.push(fetchCursorUsage());
  if (enabled.includes("deepseek")) {
    if (deepseekApiKey) {
      jobs.push(
        refreshDeepSeekBalanceInHost({ hostName, deepseekApiKey })
          .then(() => ({ status: "ok", records: [] }))
          .catch(() => ({ status: "error", records: [] })),
      );
    }
    if (Date.now() >= deepseekLoginBackoffUntil) {
      jobs.push(
        fetchDeepSeekUsage().then((res) => {
          if (res?.status === "needs_login") {
            deepseekLoginBackoffUntil = Date.now() + DEEPSEEK_LOGIN_BACKOFF_MS;
          } else if (res?.status === "ok") {
            deepseekLoginBackoffUntil = 0;
          }
          if (res?.status !== "ok" || !res?.records?.length) {
            logDiagToHost({
              source: "background:deepseek",
              status: res?.status || "unknown",
              records: res?.records?.length || 0,
              diag: res?.diag || null,
            }, { hostName });
          }
          return res;
        }),
      );
    }
  }
  if (!jobs.length) return;
  const results = await Promise.allSettled(jobs);
  const records = [];
  for (const r of results) {
    if (r.status === "fulfilled" && Array.isArray(r.value?.records)) records.push(...r.value.records);
  }
  if (records.some((r) => r?.metricType === "quota_percent")) saveQuotaToHost(records, { hostName });
  try {
    await saveUsageToHost(records, { hostName });
  } catch {
    console.warn("oh-my-tokens: browser usage cache sync failed");
  }
}

function ensureAlarm() {
  chrome.alarms.create(ALARM, { periodInMinutes: PERIOD_MINUTES });
}

chrome.runtime.onInstalled.addListener(() => {
  ensureAlarm();
  return refreshQuota();
});
chrome.runtime.onStartup.addListener(() => {
  ensureAlarm();
  return refreshQuota();
});
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === ALARM) return refreshQuota();
});
