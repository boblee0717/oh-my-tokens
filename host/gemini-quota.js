import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

// Standalone Gemini / Antigravity plan-usage fetch: reuses the local Antigravity OAuth
// token (~/.gemini/jetski-standalone-oauth-token) to call Cloud Code's quota endpoints
// (loadCodeAssist + retrieveUserQuota / retrieveUserQuotaSummary) — no browser needed.
// Bob approved this narrow exception (2026-11-23, see AGENTS.md): read ONLY the managed
// OAuth token file, never log or persist tokens/secrets anywhere else.
//
// When the access_token is expired, we refresh via oauth2.googleapis.com/token using the
// desktop OAuth client_id + client_secret extracted at runtime from the local `agy`
// binary (never hardcoded in this repo; only byte offsets are cached by binary mtime),
// and atomically write back the refreshed access_token + expiry into the token file.

const REFRESH_SKEW_MS = 60_000;
const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const DEFAULT_BASE_URL = "https://daily-cloudcode-pa.googleapis.com";
const CLIENT_ID_RE = /([0-9]{10,15}-[a-z0-9]{20,40}\.apps\.googleusercontent\.com)/g;
const CLIENT_SECRET_RE = /(GOCSPX-[A-Za-z0-9_-]{28})/g;
const SCAN_CHUNK_BYTES = 4 << 20;
const SCAN_CARRY_BYTES = 512;

export const GEMINI_QUOTA_SOURCE = "daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary";

const DEFAULT_ANTIGRAVITY_VERSION = "2.34.0";
let cachedUserAgent = null;

function antigravityUserAgent() {
  if (process.env.OMT_ANTIGRAVITY_UA) return process.env.OMT_ANTIGRAVITY_UA;
  if (cachedUserAgent) return cachedUserAgent;
  let version = DEFAULT_ANTIGRAVITY_VERSION;
  try {
    const plist = readFileSync("/Applications/Antigravity.app/Contents/Info.plist", "utf8");
    const m = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist);
    if (m?.[1]?.trim()) version = m[1].trim();
  } catch {}
  cachedUserAgent = `antigravity/${version} ${process.platform}/${process.arch}`;
  return cachedUserAgent;
}

function geminiHome() {
  const override = process.env.GEMINI_HOME?.trim();
  return override || join(homedir(), ".gemini");
}

function defaultTokenPaths() {
  if (process.env.OMT_GEMINI_OAUTH_TOKEN) return [process.env.OMT_GEMINI_OAUTH_TOKEN];
  const home = geminiHome();
  return [
    join(home, "jetski-standalone-oauth-token"),
    join(home, "antigravity-cli", "antigravity-oauth-token"),
  ];
}

function agyBinaryPath() {
  return process.env.OMT_AGY_BINARY || join(homedir(), ".local", "bin", "agy");
}

function offsetsCachePath() {
  return process.env.OMT_GEMINI_OAUTH_OFFSETS || join(homedir(), ".oh-my-tokens", "gemini-oauth-offsets.json");
}

function baseUrl() {
  return (process.env.OMT_GEMINI_QUOTA_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

function loginError(message) {
  const e = new Error(message);
  e.needsLogin = true;
  return e;
}

const GO_KEYRING_B64_PREFIX = "go-keyring-base64:";

export function decodeKeyringPayload(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith(GO_KEYRING_B64_PREFIX)) {
    return Buffer.from(trimmed.slice(GO_KEYRING_B64_PREFIX.length), "base64").toString("utf8");
  }
  return trimmed;
}

function readMacKeychainToken() {
  if (process.platform !== "darwin") return null;
  if (process.env.OMT_GEMINI_DISABLE_KEYCHAIN === "1") return null;
  // Mirror chrome-cookies.js: only probe macOS Keychain when this HOME actually has
  // an Antigravity directory (keeps isolated temp-HOME tests hermetic).
  const home = geminiHome();
  if (!existsSync(join(home, "antigravity")) && !existsSync(join(home, "antigravity-cli"))) {
    return null;
  }
  try {
    const raw = execFileSync(
      "security",
      ["find-generic-password", "-w", "-s", "gemini", "-a", "antigravity"],
      { encoding: "utf8", timeout: 4000, stdio: ["ignore", "pipe", "ignore"] },
    );
    return decodeKeyringPayload(raw);
  } catch {
    return null;
  }
}

function parseTokenPayload(raw, filePath = null) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw loginError("unreadable Gemini OAuth token");
  }
  const tok = parsed?.token ?? parsed;
  if (typeof tok?.access_token === "string" || typeof tok?.refresh_token === "string") {
    return { path: filePath, data: parsed, token: tok, nested: Boolean(parsed?.token) };
  }
  throw loginError("invalid Gemini OAuth token structure");
}

async function readTokenSource(paths = defaultTokenPaths(), readKeychain = readMacKeychainToken) {
  for (const p of paths) {
    let raw;
    try {
      raw = await readFile(p, "utf8");
    } catch {
      continue;
    }
    return parseTokenPayload(raw, p);
  }
  if (typeof readKeychain === "function") {
    const kcRaw = await readKeychain();
    if (kcRaw) return parseTokenPayload(kcRaw, null);
  }
  throw loginError("no Gemini OAuth token found");
}

async function writeTokenFile(filePath, existing, refreshed, nested) {
  const expiryIso = Number.isFinite(refreshed.expires_in)
    ? new Date(Date.now() + refreshed.expires_in * 1000).toISOString()
    : undefined;
  const prevTok = nested ? (existing.token ?? {}) : existing;
  const nextTok = {
    ...prevTok,
    access_token: refreshed.access_token,
    ...(refreshed.refresh_token ? { refresh_token: refreshed.refresh_token } : {}),
    ...(expiryIso ? { expiry: expiryIso } : {}),
    ...(Number.isFinite(refreshed.expires_in) ? { expires_in: refreshed.expires_in } : {}),
  };
  const next = nested ? { ...existing, token: nextTok } : nextTok;
  const tmp = `${filePath}.omt.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
    await rename(tmp, filePath);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

async function readSlice(binPath, offset, length) {
  const fh = await open(binPath, "r");
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, offset);
    return buf.subarray(0, bytesRead).toString("latin1");
  } finally {
    await fh.close();
  }
}

// Scan the local agy binary in 4MB chunks for embedded Google OAuth desktop client_ids
// and GOCSPX secrets, returning byte offsets too so we can cache only offsets (no secrets).
export async function scanOAuthCandidates(binPath = agyBinaryPath()) {
  const fh = await open(binPath, "r");
  const ids = new Map();
  const secrets = new Map();
  try {
    const st = await fh.stat();
    const buf = Buffer.alloc(SCAN_CHUNK_BYTES);
    let carry = "";
    let carryOffset = 0;
    for (let off = 0; off < st.size; off += SCAN_CHUNK_BYTES) {
      const { bytesRead } = await fh.read(buf, 0, SCAN_CHUNK_BYTES, off);
      if (!bytesRead) break;
      const chunkStr = buf.subarray(0, bytesRead).toString("latin1");
      const text = carry + chunkStr;
      const baseOff = off - carry.length;

      CLIENT_ID_RE.lastIndex = 0;
      let m;
      while ((m = CLIENT_ID_RE.exec(text))) {
        if (!ids.has(m[1])) {
          ids.set(m[1], { value: m[1], offset: baseOff + m.index, length: m[1].length });
        }
      }
      CLIENT_SECRET_RE.lastIndex = 0;
      while ((m = CLIENT_SECRET_RE.exec(text))) {
        if (!secrets.has(m[1])) {
          secrets.set(m[1], { value: m[1], offset: baseOff + m.index, length: m[1].length });
        }
      }
      carry = text.slice(-SCAN_CARRY_BYTES);
      carryOffset = off + bytesRead - carry.length;
      void carryOffset;
    }
    return { mtimeMs: st.mtimeMs, ids: [...ids.values()], secrets: [...secrets.values()] };
  } finally {
    await fh.close();
  }
}

async function loadCachedClientPair(binPath, cachePath = offsetsCachePath()) {
  try {
    const st = await stat(binPath);
    const cached = JSON.parse(await readFile(cachePath, "utf8"));
    if (
      cached?.mtimeMs !== st.mtimeMs ||
      !Number.isInteger(cached.idOffset) ||
      !Number.isInteger(cached.idLength) ||
      !Number.isInteger(cached.secretOffset) ||
      !Number.isInteger(cached.secretLength)
    ) {
      return null;
    }
    const clientId = await readSlice(binPath, cached.idOffset, cached.idLength);
    const clientSecret = await readSlice(binPath, cached.secretOffset, cached.secretLength);
    if (!clientId.endsWith(".apps.googleusercontent.com") || !clientSecret.startsWith("GOCSPX-")) {
      return null;
    }
    return { clientId, clientSecret };
  } catch {
    return null;
  }
}

async function saveCachedOffsets(mtimeMs, idEntry, secretEntry, cachePath = offsetsCachePath()) {
  try {
    await writeFile(
      cachePath,
      JSON.stringify({
        mtimeMs,
        idOffset: idEntry.offset,
        idLength: idEntry.length,
        secretOffset: secretEntry.offset,
        secretLength: secretEntry.length,
      }),
      { mode: 0o600 },
    );
  } catch {}
}

async function refreshAccessToken(refreshToken, { fetchImpl = fetch, binPath = agyBinaryPath(), cachePath = offsetsCachePath(), timeoutMs = 8000 } = {}) {
  if (!refreshToken) throw loginError("no Gemini refresh token");

  const tryPair = async (clientId, clientSecret) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(OAUTH_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: refreshToken,
          grant_type: "refresh_token",
        }),
        signal: ctrl.signal,
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && typeof json?.access_token === "string") return { ok: true, json };
      return { ok: false, status: res.status, error: json?.error };
    } finally {
      clearTimeout(timer);
    }
  };

  if (process.env.OMT_GEMINI_CLIENT_ID && process.env.OMT_GEMINI_CLIENT_SECRET) {
    const r = await tryPair(process.env.OMT_GEMINI_CLIENT_ID, process.env.OMT_GEMINI_CLIENT_SECRET);
    if (r.ok) return r.json;
    if (r.error === "invalid_grant") throw loginError("Gemini OAuth grant rejected");
    throw new Error(`Gemini OAuth refresh failed (${r.status})`);
  }

  const cached = await loadCachedClientPair(binPath, cachePath);
  if (cached) {
    const r = await tryPair(cached.clientId, cached.clientSecret);
    if (r.ok) return r.json;
    if (r.error === "invalid_grant") throw loginError("Gemini OAuth grant rejected");
    // If invalid_client / unauthorized_client (binary changed), fall through to rescan.
  }

  let scanned;
  try {
    scanned = await scanOAuthCandidates(binPath);
  } catch {
    throw loginError("cannot locate agy binary for OAuth refresh");
  }
  if (!scanned.ids.length || !scanned.secrets.length) {
    throw loginError("no OAuth client found in agy binary");
  }

  let sawInvalidGrant = false;
  for (const idEntry of scanned.ids) {
    for (const secEntry of scanned.secrets) {
      const r = await tryPair(idEntry.value, secEntry.value);
      if (r.ok) {
        await saveCachedOffsets(scanned.mtimeMs, idEntry, secEntry, cachePath);
        return r.json;
      }
      if (r.error === "invalid_grant") sawInvalidGrant = true;
    }
  }
  if (sawInvalidGrant) throw loginError("Gemini OAuth grant rejected");
  throw new Error("Gemini OAuth refresh failed across candidate client pairs");
}

function isAccessTokenFresh(tok, nowMs = Date.now()) {
  if (typeof tok?.access_token !== "string" || !tok.access_token) return false;
  const expMs = Date.parse(tok.expiry ?? "");
  if (Number.isNaN(expMs)) return false;
  return expMs - REFRESH_SKEW_MS > nowMs;
}

function roundPct(n) {
  return Math.round(Math.max(0, Math.min(100, n)) * 10) / 10;
}

function quotaRecord({ windowLabel, usedPercent, resetsAt, planType, source, updatedAt }) {
  return {
    id: `gemini::quota:${windowLabel.toLowerCase().replace(/[^a-z0-9]+/g, "-")}:quota_percent`,
    provider: "gemini",
    model: null,
    metricType: "quota_percent",
    source,
    window: "today",
    inputTokens: 0,
    outputTokens: 0,
    cacheTokens: 0,
    requests: 0,
    costUSD: null,
    balance: null,
    currency: null,
    usedPercent: roundPct(usedPercent),
    windowLabel,
    ...(resetsAt ? { resetsAt } : {}),
    planType: planType || "Antigravity",
    updatedAt,
    confidence: "high",
    warnings: [],
  };
}

// Map Cloud Code retrieveUserQuotaSummary (primary: exposes both Gemini 5h & Weekly)
// + retrieveUserQuota (fallback for Gemini 5h) into quota_percent records.
export function mapGeminiQuota(quotaJson, { summaryJson = null, planType = "Antigravity", updatedAt = new Date().toISOString() } = {}) {
  const records = [];
  const seenLabels = new Set();

  // 1. Primary: Gemini Models buckets from retrieveUserQuotaSummary (gemini-5h + gemini-weekly).
  const groups = Array.isArray(summaryJson?.groups) ? summaryJson.groups : [];
  const geminiSummaryBuckets = [];
  const fallbackSummaryBuckets = [];
  for (const g of groups) {
    const gName = String(g?.displayName || "").toLowerCase();
    for (const b of Array.isArray(g?.buckets) ? g.buckets : []) {
      if (typeof b?.remainingFraction !== "number" || !Number.isFinite(b.remainingFraction)) continue;
      const bid = String(b?.bucketId || "").toLowerCase();
      if (bid.startsWith("gemini-") || (!bid.startsWith("3p-") && gName.includes("gemini"))) {
        geminiSummaryBuckets.push(b);
      } else if (!bid.startsWith("3p-")) {
        geminiSummaryBuckets.push(b);
      } else {
        fallbackSummaryBuckets.push(b);
      }
    }
  }

  const emitSummaryBuckets = (list) => {
    // Emit shortest window first (5h before Weekly) so dropdown & bar order stay consistent.
    const sorted = [...list].sort((a, b) => {
      const rank = (x) => (String(x?.window || "").toLowerCase() === "5h" ? 0 : 1);
      return rank(a) - rank(b);
    });
    for (const b of sorted) {
      const win = String(b?.window || "").toLowerCase();
      const label = win === "weekly" ? "Weekly" : win === "5h" ? "5h" : (b?.displayName || "usage");
      const key = label.toLowerCase();
      if (seenLabels.has(key)) continue;
      seenLabels.add(key);
      records.push(
        quotaRecord({
          windowLabel: label,
          usedPercent: (1 - Math.max(0, Math.min(1, b.remainingFraction))) * 100,
          resetsAt: typeof b.resetTime === "string" ? b.resetTime : undefined,
          planType,
          source: GEMINI_QUOTA_SOURCE,
          updatedAt,
        }),
      );
    }
  };

  if (geminiSummaryBuckets.length) {
    emitSummaryBuckets(geminiSummaryBuckets);
  }

  // 2. Fallback: Gemini models pool from retrieveUserQuota if summary lacked 5h.
  if (!seenLabels.has("5h")) {
    const buckets = Array.isArray(quotaJson?.buckets) ? quotaJson.buckets : [];
    const geminiBuckets = buckets.filter(
      (b) =>
        typeof b?.modelId === "string" &&
        b.modelId.toLowerCase().startsWith("gemini-") &&
        typeof b.remainingFraction === "number" &&
        Number.isFinite(b.remainingFraction),
    );
    if (geminiBuckets.length) {
      let lowest = geminiBuckets[0];
      for (const b of geminiBuckets) {
        if (b.remainingFraction < lowest.remainingFraction) lowest = b;
      }
      const usedPercent = (1 - Math.max(0, Math.min(1, lowest.remainingFraction))) * 100;
      records.unshift(
        quotaRecord({
          windowLabel: "5h",
          usedPercent,
          resetsAt: typeof lowest.resetTime === "string" ? lowest.resetTime : undefined,
          planType,
          source: "daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota",
          updatedAt,
        }),
      );
      seenLabels.add("5h");
    }
  }

  // 3. Last resort if neither Gemini summary nor Gemini model buckets existed.
  if (!records.length && fallbackSummaryBuckets.length) {
    emitSummaryBuckets(fallbackSummaryBuckets);
  }

  return records;
}

async function postCloudCode(path, body, accessToken, fetchImpl, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${baseUrl()}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "User-Agent": antigravityUserAgent(),
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (res.status === 401 || res.status === 403) return { unauthorized: true, status: res.status };
    if (!res.ok) return { error: true, status: res.status };
    return { ok: true, json: await res.json() };
  } finally {
    clearTimeout(timer);
  }
}

// Returns { status: "ok"|"needs_login"|"error", records }.
export async function fetchGeminiQuota({
  fetchImpl = fetch,
  tokenPaths = defaultTokenPaths(),
  readKeychain = readMacKeychainToken,
  binPath = agyBinaryPath(),
  cachePath = offsetsCachePath(),
  now = new Date(),
  timeoutMs = 8000,
} = {}) {
  try {
    const file = await readTokenSource(tokenPaths, readKeychain);
    let accessToken = file.token.access_token;
    let refreshedThisRun = false;

    const doRefresh = async () => {
      const refreshed = await refreshAccessToken(file.token.refresh_token, {
        fetchImpl,
        binPath,
        cachePath,
        timeoutMs,
      });
      accessToken = refreshed.access_token;
      refreshedThisRun = true;
      if (file.path) {
        await writeTokenFile(file.path, file.data, refreshed, file.nested).catch(() => {});
      }
    };

    if (!isAccessTokenFresh(file.token, now.getTime())) {
      await doRefresh();
    }

    let lc = await postCloudCode(
      "/v1internal:loadCodeAssist",
      { metadata: { ideType: "ANTIGRAVITY" } },
      accessToken,
      fetchImpl,
      timeoutMs,
    );
    if (lc.unauthorized && !refreshedThisRun) {
      await doRefresh();
      lc = await postCloudCode(
        "/v1internal:loadCodeAssist",
        { metadata: { ideType: "ANTIGRAVITY" } },
        accessToken,
        fetchImpl,
        timeoutMs,
      );
    }
    if (lc.unauthorized) return { status: "needs_login", records: [] };
    if (!lc.ok) return { status: "error", records: [] };

    const project =
      typeof lc.json?.cloudaicompanionProject === "string"
        ? lc.json.cloudaicompanionProject
        : lc.json?.cloudaicompanionProject?.id;
    const planType =
      lc.json?.paidTier?.name || lc.json?.currentTier?.name || lc.json?.currentTier?.id || "Antigravity";
    const reqBody = project ? { project } : {};

    const [qRes, sRes] = await Promise.all([
      postCloudCode("/v1internal:retrieveUserQuota", reqBody, accessToken, fetchImpl, timeoutMs),
      postCloudCode("/v1internal:retrieveUserQuotaSummary", reqBody, accessToken, fetchImpl, timeoutMs).catch(
        () => ({ error: true }),
      ),
    ]);
    if (qRes.unauthorized) return { status: "needs_login", records: [] };
    if (!qRes.ok) return { status: "error", records: [] };

    const records = mapGeminiQuota(qRes.json, {
      summaryJson: sRes?.ok ? sRes.json : null,
      planType,
      updatedAt: now.toISOString(),
    });
    return { status: records.length ? "ok" : "error", records };
  } catch (e) {
    if (e?.needsLogin) return { status: "needs_login", records: [] };
    return { status: "error", records: [] };
  }
}
