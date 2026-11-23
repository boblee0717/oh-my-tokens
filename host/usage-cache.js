import { mkdir, writeFile, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

// Cache for browser/remote usage that the host or extension fetches from web dashboards
// or APIs (e.g. Cursor usage events, DeepSeek web usage & Extension-Options balance).
// Kept separate from quota-cache.json (which holds quota_percent). The menu bar merges
// these records into the local report.

export function usageCachePath() {
  return join(homedir(), ".oh-my-tokens", "usage-cache.json");
}

function usageBucket(metricType) {
  return metricType === "balance" ? "balance" : "usage";
}

export async function writeUsageCache(records, savedAt = new Date().toISOString()) {
  const recs = Array.isArray(records) ? records : [];
  await mkdir(join(homedir(), ".oh-my-tokens"), { recursive: true });
  await writeFile(usageCachePath(), JSON.stringify({ savedAt, records: recs }, null, 2));
  return recs;
}

export async function readUsageCache() {
  try {
    const parsed = JSON.parse(await readFile(usageCachePath(), "utf8"));
    return {
      savedAt: parsed?.savedAt ?? null,
      records: Array.isArray(parsed?.records) ? parsed.records : [],
    };
  } catch {
    return { savedAt: null, records: [] };
  }
}

// Replace cached records for the named providers/buckets while keeping other providers
// (and untouched buckets, e.g. DeepSeek balance vs DeepSeek tokens) intact.
export async function mergeUsageCache(records, providers, opts = {}) {
  const incoming = Array.isArray(records) ? records : [];
  const replaceProviders = new Set(Array.isArray(providers) ? providers : []);
  const savedAt = typeof opts === "string" ? opts : (opts.savedAt ?? new Date().toISOString());
  const explicitBuckets = typeof opts === "object" && Array.isArray(opts.buckets) ? new Set(opts.buckets) : null;

  // Map each provider being updated to the set of buckets ("usage" | "balance") to replace.
  const bucketsByProvider = new Map();
  for (const p of replaceProviders) {
    if (explicitBuckets) {
      bucketsByProvider.set(p, new Set(explicitBuckets));
    } else {
      const fromIncoming = new Set(
        incoming.filter((r) => r?.provider === p).map((r) => usageBucket(r.metricType)),
      );
      bucketsByProvider.set(p, fromIncoming.size ? fromIncoming : new Set(["usage"]));
    }
  }

  const existing = await readUsageCache();
  const kept = existing.records.filter((r) => {
    const bset = bucketsByProvider.get(r?.provider);
    if (!bset) return true;
    return !bset.has(usageBucket(r?.metricType));
  });
  const added = incoming.filter((r) => replaceProviders.has(r?.provider));
  return writeUsageCache([...kept, ...added], savedAt);
}
