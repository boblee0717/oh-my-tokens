import { buildUsageReport } from "./report.js";
import { fetchGeminiQuota } from "./gemini-quota.js";
import { mergeQuotaCache } from "./quota-cache.js";
import { mergeUsageCache } from "./usage-cache.js";
import { parseDeepSeekUsage } from "./parsers/deepseek.js";
import { checkUpdate, applyUpdate } from "./update-manager.js";

const HOST_VERSION = "0.0.0-m5";
const MAX_MESSAGE = 64 * 1024 * 1024;

function readMessage() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let need = -1;

    const onData = (chunk) => {
      chunks.push(chunk);
      const buf = Buffer.concat(chunks);
      if (need < 0 && buf.length >= 4) {
        need = buf.readUInt32LE(0);
        if (need > MAX_MESSAGE) {
          cleanup();
          reject(new Error(`message too large: ${need}`));
          return;
        }
      }
      if (need >= 0 && buf.length >= 4 + need) {
        cleanup();
        try {
          resolve(JSON.parse(buf.subarray(4, 4 + need).toString("utf8")));
        } catch (e) {
          reject(e);
        }
      }
    };
    const onEnd = () => {
      cleanup();
      resolve(null);
    };
    const cleanup = () => {
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
    };

    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
  });
}

function writeMessage(obj) {
  return new Promise((resolve, reject) => {
    const json = Buffer.from(JSON.stringify(obj), "utf8");
    const header = Buffer.alloc(4);
    header.writeUInt32LE(json.length, 0);
    process.stdout.write(Buffer.concat([header, json]), (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function isCacheableBrowserUsage(r) {
  if (!r || !r.provider) return false;
  if (r.provider === "cursor") return ["measured_tokens", "estimated_cost"].includes(r.metricType);
  if (r.provider === "deepseek") return ["measured_tokens", "estimated_cost", "balance"].includes(r.metricType);
  return false;
}

async function main() {
  const req = (await readMessage());
  process.stdin.pause();

  if (req?.type === "getGeminiQuota") {
    await writeMessage(await fetchGeminiQuota());
    return;
  }

  if (req && req.type === "saveUsage") {
    const pushed = (Array.isArray(req.records) ? req.records : []).filter(isCacheableBrowserUsage);
    // An empty/failed browser fetch must not erase the last successful snapshot.
    if (pushed.length) {
      const providers = [...new Set(pushed.map((r) => r.provider))];
      await mergeUsageCache(pushed, providers);
    }
    await writeMessage({ ok: true, saved: pushed.length });
    process.exitCode = 0;
    return;
  }

  if (req && req.type === "getDeepSeekBalance") {
    const apiKey = typeof req.deepseekApiKey === "string" ? req.deepseekApiKey : undefined;
    try {
      const records = await parseDeepSeekUsage({ apiKey });
      if (records.length) {
        await mergeUsageCache(records, ["deepseek"], { buckets: ["balance"] });
      }
      await writeMessage({ ok: true, records });
    } catch (e) {
      await writeMessage({ ok: false, records: [], error: e instanceof Error ? e.message : String(e) });
    }
    process.exitCode = 0;
    return;
  }

  // saveQuota: the popup pushes its browser-fetched quota_percent records so the
  // menu-bar plugin can show plan usage. Cache them and ack; don't build a report.
  if (req && req.type === "saveQuota") {
    const pushed = (Array.isArray(req.records) ? req.records : []).filter(
      (r) => r && r.metricType === "quota_percent"
    );
    // Replace only the providers the extension actually sent; leave others (e.g. the
    // host's own standalone Cursor records) intact.
    const providers = [...new Set(pushed.map((r) => r.provider))];
    await mergeQuotaCache(pushed, providers);
    await writeMessage({ ok: true, saved: pushed.length });
    process.exitCode = 0;
    return;
  }

  if (req && req.type === "logDiag") {
    try {
      const safe = JSON.stringify(req.detail ?? null).slice(0, 500);
      console.error(`[${new Date().toISOString()}] omt diag: ${safe}`);
    } catch {}
    await writeMessage({ ok: true });
    process.exitCode = 0;
    return;
  }

  if (req && req.type === "checkUpdate") {
    const update = await checkUpdate();
    await writeMessage({ ok: true, update });
    process.exitCode = 0;
    return;
  }

  if (req && req.type === "applyUpdate") {
    await writeMessage(await applyUpdate());
    process.exitCode = 0;
    return;
  }

  const deepseekApiKey =
    req && typeof req.deepseekApiKey === "string" ? req.deepseekApiKey : undefined;
  const report = await buildUsageReport(HOST_VERSION, { deepseekApiKey });
  await writeMessage(report);
  process.exitCode = 0;
}

main().catch((e) => {
  console.error(`oh-my-tokens native host failed: ${e instanceof Error ? e.stack : String(e)}`);
  process.exitCode = 1;
});
