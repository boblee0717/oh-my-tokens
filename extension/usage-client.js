// Data layer for the popup. Prefers the local Native Messaging host; falls back to
// a bundled synthetic sample so the UI is viewable before the host is installed (M5).

export const DEFAULT_HOST_NAME = "com.ohmytokens.host";
export const DEFAULT_NATIVE_TIMEOUT_MS = 10000;
// A full report scans local session history; it can legitimately exceed the
// shorter deadline used by lightweight native commands such as checkUpdate.
export const DEFAULT_USAGE_TIMEOUT_MS = 30000;

function nativeErrorMessage(error) {
  if (!error) return "unknown native host error";
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "object" && typeof error.message === "string") return error.message;
  return String(error);
}

function requestPayload(deepseekApiKey) {
  const payload = { type: "getUsage" };
  if (deepseekApiKey) payload.deepseekApiKey = deepseekApiKey;
  return payload;
}

function viaSendNativeMessage(hostName, payload, timeoutMs = DEFAULT_NATIVE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("native host timeout"));
    }, timeoutMs);

    try {
      chrome.runtime.sendNativeMessage(hostName, payload, (msg) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const err = chrome.runtime.lastError;
        if (err) {
          reject(new Error(err.message || "native host disconnected"));
          return;
        }
        if (!msg) {
          reject(new Error("native host returned no response"));
          return;
        }
        resolve(msg);
      });
    } catch (e) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    }
  });
}

function viaNativePort(hostName, payload, timeoutMs = DEFAULT_NATIVE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let port;
    try {
      port = chrome.runtime.connectNative(hostName);
    } catch (e) {
      reject(e);
      return;
    }
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { port.disconnect(); } catch {}
      reject(new Error("native host timeout"));
    }, timeoutMs);

    port.onMessage.addListener((msg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { port.disconnect(); } catch {}
      resolve(msg);
    });
    port.onDisconnect.addListener(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(chrome.runtime.lastError?.message || "native host disconnected"));
    });

    port.postMessage(payload);
  });
}

async function nativeRequest(hostName, payload, timeoutMs = DEFAULT_NATIVE_TIMEOUT_MS) {
  if (
    typeof chrome === "undefined" ||
    !(chrome.runtime?.sendNativeMessage || chrome.runtime?.connectNative)
  ) {
    throw new Error("native messaging API unavailable in this context");
  }
  return chrome.runtime?.sendNativeMessage
    ? await viaSendNativeMessage(hostName, payload, timeoutMs)
    : await viaNativePort(hostName, payload, timeoutMs);
}

// Push the browser-fetched quota_percent records to the native host so it can cache them
// for non-browser consumers (the macOS menu-bar plugin). Fire-and-forget: best effort,
// never blocks or breaks the popup; no-op when native messaging is unavailable.
export function saveQuotaToHost(records, { hostName = DEFAULT_HOST_NAME } = {}) {
  const quota = (Array.isArray(records) ? records : []).filter(
    (r) => r && r.metricType === "quota_percent",
  );
  try {
    if (typeof chrome === "undefined" || !chrome.runtime?.sendNativeMessage) return;
    chrome.runtime.sendNativeMessage(hostName, { type: "saveQuota", records: quota }, () => {
      void chrome.runtime?.lastError; // swallow — caching is best-effort
    });
  } catch {
    // ignore — caching quota for the menu bar is never required for the popup to work
  }
}

function isSyncableBrowserUsage(r) {
  if (!r || !r.provider) return false;
  if (r.provider === "cursor") return ["measured_tokens", "estimated_cost"].includes(r.metricType);
  if (r.provider === "deepseek") return ["measured_tokens", "estimated_cost", "balance"].includes(r.metricType);
  return false;
}

// Browser-sourced usage (Cursor tokens, DeepSeek tokens/balance) feeds SwiftBar when
// macOS denies cookie-file access or credentials live only in the browser.
export async function saveUsageToHost(records, { hostName = DEFAULT_HOST_NAME } = {}) {
  const usage = (Array.isArray(records) ? records : []).filter(isSyncableBrowserUsage);
  if (!usage.length) return;
  const response = await nativeRequest(hostName, { type: "saveUsage", records: usage });
  if (response?.ok !== true || response.saved !== usage.length) {
    throw new Error("native host did not save browser usage");
  }
}

export async function getGeminiQuota({ hostName = DEFAULT_HOST_NAME } = {}) {
  const result = await nativeRequest(hostName, { type: "getGeminiQuota" }, DEFAULT_USAGE_TIMEOUT_MS);
  // Older hosts answer unknown commands with a full usage report.
  return result?.status === "ok" ? result : { status: result?.status || "error", records: [] };
}

export async function refreshDeepSeekBalanceInHost({
  hostName = DEFAULT_HOST_NAME,
  deepseekApiKey,
  nativeTimeoutMs = DEFAULT_NATIVE_TIMEOUT_MS,
} = {}) {
  if (!deepseekApiKey) return { ok: true, records: [] };
  return nativeRequest(hostName, { type: "getDeepSeekBalance", deepseekApiKey }, nativeTimeoutMs);
}

// Non-secret diagnostic line written to ~/.oh-my-tokens/host.log (fire-and-forget).
export function logDiagToHost(detail, { hostName = DEFAULT_HOST_NAME } = {}) {
  try {
    if (typeof chrome === "undefined" || !chrome.runtime?.sendNativeMessage) return;
    chrome.runtime.sendNativeMessage(hostName, { type: "logDiag", detail }, () => {
      void chrome.runtime?.lastError;
    });
  } catch {}
}

async function viaSample() {
  const url =
    typeof chrome !== "undefined" && chrome.runtime?.getURL
      ? chrome.runtime.getURL("sample-report.json")
      : "sample-report.json";
  const res = await fetch(url);
  const report = await res.json();
  report._source = "sample";
  return report;
}

// Returns a UsageReport. `_source` is "native" or "sample" so the UI can flag preview mode.
// `deepseekApiKey` (from extension options) is forwarded to the host for the balance lookup.
export async function getUsageReport({
  hostName = DEFAULT_HOST_NAME,
  deepseekApiKey,
  nativeTimeoutMs = DEFAULT_USAGE_TIMEOUT_MS,
} = {}) {
  let nativeError = "native messaging API unavailable in this context";
  if (
    typeof chrome !== "undefined" &&
    (chrome.runtime?.sendNativeMessage || chrome.runtime?.connectNative)
  ) {
    try {
      const report = await nativeRequest(hostName, requestPayload(deepseekApiKey), nativeTimeoutMs);
      report._source = "native";
      return report;
    } catch (e) {
      nativeError = nativeErrorMessage(e);
      // host not installed yet → preview with the sample
    }
  }
  const report = await viaSample();
  report._nativeError = nativeError;
  return report;
}

export async function checkUpdate({
  hostName = DEFAULT_HOST_NAME,
  nativeTimeoutMs = DEFAULT_NATIVE_TIMEOUT_MS,
} = {}) {
  return nativeRequest(hostName, { type: "checkUpdate" }, nativeTimeoutMs);
}

export async function applyUpdate({
  hostName = DEFAULT_HOST_NAME,
  nativeTimeoutMs = DEFAULT_NATIVE_TIMEOUT_MS,
} = {}) {
  return nativeRequest(hostName, { type: "applyUpdate" }, nativeTimeoutMs);
}
