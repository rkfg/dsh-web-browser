#!/usr/bin/env bash
# What a profile needs after installing @rkfg/dsh-web-browser.
#
#   dsh plugin --profile web add @rkfg/dsh-web-browser
#
# Nothing else: the bundle layer inserts both the plugin entry and the `@deepseek-ai/dsh-mcp-client`
# row that hands the same server to the harness as the `mcp__browser__*` tools, so the install
# works from the default port with no hand-written rows. Restart the profile, then choose which
# provider answers web_search and web_fetch on the Web settings page — the registry does not guess
# between usable providers, and the choice follows the model route, so it stays a user decision
# rather than a bundle default.
#
# Two situations still need a row, and this script prints them:
#
#   --port <p>      the bridge serves a port other than 8931, so the client row must name it;
#   --keep-existing the profile already carries its own client for this server. One `serverName`
#                   is reserved once per scope, so the bundle's row has to be switched off rather
#                   than left beside it.
#
# The script prints and changes nothing on disk.
#
#   ./scripts/install.sh [--port 8931] [--keep-existing]
set -uo pipefail
port=8931
keep=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) port=$2; shift 2 ;;
    --keep-existing) keep=1; shift ;;
    *) echo "usage: $0 [--port <port>] [--keep-existing]" >&2; exit 2 ;;
  esac
done

if [[ $port != 8931 ]]; then
  cat <<EOF
# ~/.dsh/profiles/<profile>/cordis.patch.yml — the bridge answers on ${port}, so the row the
# bundle inserts must name that port. A patch with an id replaces the row's fields and `config`
# wholesale, so every field the row needs is restated here.
- id: web-browser-mcp
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: browser
    transport: streamable-http
    url: http://localhost:${port}/mcp
    failOnStartupError: false
    toolCallTimeoutMs: 180000

# The plugin itself has to serve the same port:
- id: web-browser
  name: '@rkfg/dsh-web-browser'
  config:
    port: ${port}
EOF
fi

if [[ $keep == 1 ]]; then
  cat <<EOF
# The profile keeps its own client row for this server, so the one the bundle inserts is switched
# off: reserving the same serverName twice fails at load.
- id: web-browser-mcp
  disabled: true
EOF
fi

if [[ $port == 8931 && $keep == 0 ]]; then
  cat <<'EOF'
# Nothing to add: the bundle layer carries both rows on the default port. Restart the profile,
# then pick the Web search and Web fetch providers on the settings page.
EOF
fi
