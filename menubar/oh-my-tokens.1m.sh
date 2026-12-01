#!/usr/bin/env bash
# oh-my-tokens — SwiftBar/xbar plugin. Refreshes every 1 minute (filename ".1m.").
#
# <xbar.title>oh-my-tokens</xbar.title>
# <xbar.desc>AI coding tool usage (Claude Code / Codex / TraeX / Grok Build / DeepSeek) in the menu bar.</xbar.desc>
# <xbar.author>oh-my-tokens</xbar.author>
# <swiftbar.hideAbout>false</swiftbar.hideAbout>
#
# It runs the existing native-host CLI (host/index.js) and pipes its JSON into
# format.mjs. No new data logic — same numbers the Chrome popup shows for local
# token/cost/request data. (Login-gated quota % lives in the browser extension.)

set -euo pipefail

# Formatter prefs + this script's own path, exported so format.mjs can read the
# preferences and point the dropdown's style/provider actions back at us.
OMT_PREFS="${OMT_MENUBAR_PREFS:-$HOME/.oh-my-tokens/menubar-prefs.json}"
export OMT_MENUBAR_PREFS="$OMT_PREFS"
export OMT_PLUGIN_SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"

# Resolve a node binary even under SwiftBar's minimal PATH.
find_node() {
  for c in node /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
    if command -v "$c" >/dev/null 2>&1; then command -v "$c"; return 0; fi
  done
  # nvm default, if present
  for n in "$HOME"/.nvm/versions/node/*/bin/node; do
    [ -x "$n" ] && { echo "$n"; return 0; }
  done
  return 1
}

NODE="$(find_node || true)"
# Preserve provider preferences when changing the title style.
if [ "${1:-}" = "--set-style" ]; then
  case "${2:-}" in
    png | classic)
      "${NODE}" --input-type=module -e '
        import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
        import { dirname } from "node:path";
        const path = process.env.OMT_MENUBAR_PREFS;
        let prefs = {};
        try { prefs = JSON.parse(readFileSync(path, "utf8")); } catch {}
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, JSON.stringify({ ...prefs, titleStyle: process.argv[1] }) + "\n");
      ' "$2"
      ;;
  esac
  exit 0
fi

if [ "${1:-}" = "--toggle-provider" ]; then
  case "${2:-}" in
    claude-code | codex | traex | cursor | deepseek | kimi | gemini) ;;
    *) echo "Unknown provider: ${2:-}" >&2; exit 1 ;;
  esac
  "${NODE}" --input-type=module -e '
    import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
    import { dirname } from "node:path";
    const path = process.env.OMT_MENUBAR_PREFS;
    let prefs = {};
    try { prefs = JSON.parse(readFileSync(path, "utf8")); } catch {}
    const hidden = new Set(Array.isArray(prefs.hiddenProviders) ? prefs.hiddenProviders : []);
    const provider = process.argv[1];
    if (hidden.has(provider)) hidden.delete(provider);
    else hidden.add(provider);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ ...prefs, hiddenProviders: [...hidden] }) + "\n");
  ' "$2"
  exit 0
fi

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# format.mjs lives in a support dir (NOT the SwiftBar plugin folder — SwiftBar
# would otherwise try to run it as its own plugin). Override with OMT_FORMAT.
FORMAT="${OMT_FORMAT:-$HOME/.oh-my-tokens/menubar/format.mjs}"
[ -f "${FORMAT}" ] || FORMAT="${HERE}/format.mjs"  # dev fallback: alongside the script
# Installed host CLI (install.sh copies the runtime here).
REPORT_CLI="${OMT_HOST_CLI:-$HOME/.oh-my-tokens/native-host/host/index.js}"
# Standalone quota refresh (fetches Grok Build plan usage via the saved cookie and Kimi Code
# plan usage via the local CLI's managed OAuth token — no browser).
REFRESH_CLI="$(dirname "${REPORT_CLI}")/refresh-quota.js"
REPORT_CACHE="${OMT_REPORT_CACHE:-$HOME/.oh-my-tokens/report-cache.json}"

if [ -z "${NODE}" ]; then
  echo "🎫 ⚠︎"
  echo "---"
  echo "Node not found on PATH | color=#c0392b,#ff6b5e"
  echo "Install Node >= 18 and reload | size=11 color=#6b6b6b,#a1a1aa"
  exit 0
fi

# SwiftBar redraws after a menu action. Reuse the last report so changing a
# preference does not wait for network requests or another local history scan.
if [ "${1:-}" != "--refresh" ] && [ "${SWIFTBAR_PLUGIN_REFRESH_REASON:-}" = "MenuAction" ] && [ -s "${REPORT_CACHE}" ]; then
  exec "${NODE}" "${FORMAT}" < "${REPORT_CACHE}"
fi

if [ ! -f "${REPORT_CLI}" ]; then
  echo "🎫 ⚠︎"
  echo "---"
  echo "Host CLI not found | color=#c0392b,#ff6b5e"
  echo "${REPORT_CLI} | font=Menlo size=11 color=#6b6b6b,#a1a1aa"
  echo "Run oh-my-tokens install.sh first | size=11 color=#6b6b6b,#a1a1aa"
  exit 0
fi

# Refresh standalone quota first (best-effort, self-throttled, never blocks rendering).
[ -f "${REFRESH_CLI}" ] && "${NODE}" "${REFRESH_CLI}" 2>/dev/null || true

# No appearance detection here: the formatter emits SwiftBar "light,dark" color pairs,
# which adapt live — a snapshot of AppleInterfaceStyle would go stale between refreshes.
mkdir -p "$(dirname "${REPORT_CACHE}")"
REPORT_TMP="$(mktemp "${REPORT_CACHE}.XXXXXX")"
trap 'rm -f "${REPORT_TMP}"' EXIT
"${NODE}" "${REPORT_CLI}" > "${REPORT_TMP}" 2>/dev/null
mv -f "${REPORT_TMP}" "${REPORT_CACHE}"
trap - EXIT
exec "${NODE}" "${FORMAT}" < "${REPORT_CACHE}"
