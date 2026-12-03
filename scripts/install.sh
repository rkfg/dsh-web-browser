#!/usr/bin/env bash
# What to put into a profile after installing @rkfg/dsh-web-browser.
#
# The package installs through the harness CLI:
#
#   dsh plugin --profile web add @rkfg/dsh-web-browser@0.1.0
#
# Its bundle layer then inserts the plugin entry, and nothing else — on purpose. Two rows stay
# with the profile, because both have to name the port the user chose for the MCP server, and a
# bundle layer that guessed that port would be a silent dead row for everyone who changed it:
#
#   - the `@deepseek-ai/dsh-mcp-client` row exposing the same server as mcp__browser__* tools;
#   - the `web` row selecting the providers, without which dsh-tool-web fails WEB_PROVIDER_AMBIGUOUS.
#
# This script prints those two rows for a given port. It changes nothing on disk.
#
#   ./scripts/install.sh [--port 8931]
set -uo pipefail
port=8931
while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) port=$2; shift 2 ;;
    *) echo "usage: $0 [--port <port>]" >&2; exit 2 ;;
  esac
done

cat <<EOF
# ~/.dsh/profiles/<profile>/cordis.patch.yml — add these rows, then restart the profile.
# The plugin entry itself comes from the bundle layer of @rkfg/dsh-web-browser; only the values
# that name the port live here.

# The same browser server as interactive tools (mcp__browser__*). failOnStartupError keeps the
# profile booting while the Chrome extension has not connected yet.
- insert:
    - id: mcp-playwright
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: browser
        transport: streamable-http
        url: http://localhost:${port}/mcp
        failOnStartupError: false
        toolCallTimeoutMs: 180000

# Which provider answers web_search and web_fetch. Without it several providers are usable at
# once and the tool answers WEB_PROVIDER_AMBIGUOUS: the registry does not guess.
- id: web
  name: "@deepseek-ai/dsh-web"
  config:
    searchProvider: browser-google
    fetchProvider: browser-rendered

# If the port above is not the default 8931, tell the plugin too — the value lives in its Config:
#   - id: web-browser
#     name: '@rkfg/dsh-web-browser'
#     config:
#       port: ${port}
EOF
