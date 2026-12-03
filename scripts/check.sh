#!/usr/bin/env bash
# Verification contour. Two halves, neither of which touches a live browser:
#
#   (a) the heuristics — the browser decision, the page cap, the results parsing, the lane layout
#       and the configuration chain, asserted against the shipped module;
#   (b) an isolated harness profile under .dsh-test with its own DSH_HOME, where the entry must
#       activate and register both web providers, and where autostart switched off must prove
#       itself by no server process being spawned.
#
# A profile with no plugin entry runs too, so the contour can fail: an expectation nobody can
# falsify is decoration. The live checks against a real Chrome (test/navigate-abort.mjs,
# test/tab-isolation.mjs, test/session-dead.mjs) are separate on purpose — they need a browser and
# a human who can click Connect, so they are never part of CI.
#
#   ./scripts/check.sh
#
# The heuristics alone run with no install at all: `node test/heuristics.test.mjs`.
set -uo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
export DSH_HOME="$root/.dsh-test"
profiles="$DSH_HOME/profiles"
pkg="$root/packages/@rkfg/dsh-web-browser"
export PATH="$root/node_modules/.bin:$PATH"

command -v dsh >/dev/null || { echo "the harness CLI is required: run npm ci in $root (it installs the pinned @deepseek-ai/dsh)" >&2; exit 1; }

echo "### unit: heuristics"
node "$root/test/heuristics.test.mjs"
unit_status=$?

# --- contour profiles: rebuilt from scratch on every run ---
make_profile() {
  local name=$1
  shift
  local dir="$profiles/$name"
  rm -rf "$dir"
  mkdir -p "$dir"
  echo '[]' > "$dir/cordis.yml"
  local bundles
  bundles=$(printf '"%s",' "$@" | sed 's/,$//')
  printf '{\n  "name": "dsh-profile-%s",\n  "private": true,\n  "dependencies": {},\n  "dsh": { "profile": { "bundles": [%s] } }\n}\n' "$name" "$bundles" > "$dir/package.json"
}

make_profile basetest '@deepseek-ai/dsh-base' '@deepseek-ai/dsh-headless'
make_profile plugintest '@deepseek-ai/dsh-base' '@deepseek-ai/dsh-headless' '@rkfg/dsh-web-browser'
make_profile configtest '@deepseek-ai/dsh-base' '@deepseek-ai/dsh-headless'
# bundletest is the shape a fresh install leaves behind: the bundle in the profile list and an
# empty patch file. Whatever the bundle layer does not insert here, nobody inserts.
make_profile bundletest '@deepseek-ai/dsh-base' '@deepseek-ai/dsh-headless' '@rkfg/dsh-web-browser'

# plugintest is the bundle form: the package as npm would lay it out, so its own patch layer is
# what inserts the entry and the profile only carries values. This is the row users copy.
mkdir -p "$profiles/plugintest/node_modules/@rkfg"
cp -r "$pkg" "$profiles/plugintest/node_modules/@rkfg/dsh-web-browser"
cp "$root/test/web-providers-probe.js" "$profiles/plugintest/probe.js"
cat > "$profiles/plugintest/cordis.patch.yml" <<'PATCH'
# the entry itself comes from the bundle layer of the package; the profile only picks providers,
# which is the block the README tells the user to add next to the port it has to agree with
- id: web
  name: '@deepseek-ai/dsh-web'
  config:
    searchProvider: browser-google
    fetchProvider: browser-rendered
- insert:
    - id: web-providers-probe
      name: ./probe.js
PATCH

# configtest is the profile-entry form with values written in the patch: the same values the
# environment also carries, deliberately different, so the priority chain is judged rather than
# asserted in a unit test only.
mkdir -p "$profiles/configtest/web-browser"
cp "$pkg"/index.js "$pkg"/bridge.mjs "$pkg"/package.json "$profiles/configtest/web-browser/"
cp "$root/test/web-providers-probe.js" "$profiles/configtest/probe.js"
cat > "$profiles/configtest/cordis.patch.yml" <<'PATCH'
- id: web
  name: '@deepseek-ai/dsh-web'
  config:
    searchProvider: browser-google
    fetchProvider: browser-rendered
- insert:
    - id: web-browser
      name: ./web-browser/index.js
      config:
        port: 8951
        autostart: false
        searchEnabled: false
        lanes: 2
    - id: web-providers-probe
      name: ./probe.js
PATCH

# basetest has no plugin row at all: the probe must report the providers as absent, which is what
# proves the two profiles above are actually asserting something.
cp "$root/test/web-providers-probe.js" "$profiles/basetest/probe.js"
cat > "$profiles/basetest/cordis.patch.yml" <<'PATCH'
- insert:
    - id: web-providers-probe
      name: ./probe.js
PATCH

mkdir -p "$DSH_HOME/run"

run_profile() {
  local name=$1
  shift
  (cd "$DSH_HOME/run" && env "$@" timeout "${DSH_TEST_TIMEOUT:-120}" dsh --profile "$name" 2>&1) | tee "$DSH_HOME/$name.txt" | sed -n '/==== RESULT/,/^================/p'
}

echo
echo "### basetest: no plugin entry (the contour must be able to fail)"
run_profile basetest DSH_PROBE_EXPECT_UNAVAILABLE=0

echo
echo "### plugintest: bundle form, autostart and search switched off through the environment"
# DSH_PROBE_TOKEN asks the mounted bridge where it found the token. This composition has no
# credentials store, so the environment is the only source — the optional seam has to degrade to
# it rather than hold the entry back. The token value itself is never printed.
run_profile plugintest DSH_BROWSER_AUTOSTART=0 DSH_BROWSER_SEARCH=0 DSH_BROWSER_MCP_PORT=8941 DSH_PROBE_EXPECT_UNAVAILABLE=1 DSH_PROBE_TOKEN=1 DSH_BROWSER_EXTENSION_TOKEN=contour-token "DSH_PROBE_BRIDGE=file://$profiles/plugintest/node_modules/@rkfg/dsh-web-browser/bridge.mjs"

echo
echo "### configtest: values from the patch, environment pointing at a different port"
run_profile configtest DSH_BROWSER_MCP_PORT=9010 DSH_PROBE_EXPECT_UNAVAILABLE=1 DSH_PROBE_TOKEN=1 "DSH_PROBE_BRIDGE=file://$profiles/configtest/web-browser/bridge.mjs"

# bundletest is the shape a fresh install leaves behind: the bundle in the profile list and no
# patch file at all. Whatever the bundle layer fails to insert here, nothing else inserts.
echo
echo "### bundletest: the bundle alone, no profile rows"
run_profile bundletest DSH_BROWSER_AUTOSTART=0 > /dev/null

# The dump is the cheapest way to see the rows as the loader sees them, with the layer that
# contributed each one named — which is the claim the README makes about a fresh install.
echo
echo "### composition: the bundle layer inserts the MCP client row"
(cd "$DSH_HOME/run" && dsh --profile bundletest --dump-config) > "$DSH_HOME/bundletest-dump.txt" 2>&1
sed -n '/# == @rkfg\/dsh-web-browser/,/^# ==/p' "$DSH_HOME/bundletest-dump.txt" | head -14

# The dump above is for the eye; the list below is what makes the contour red or green. Every
# expectation is a line a probe has to print, so a silent regression in the entry or in the
# registry wiring cannot pass by nobody noticing that the output changed.
echo
echo "### expectations"
python3 - "$DSH_HOME/basetest.txt" "$DSH_HOME/plugintest.txt" "$DSH_HOME/configtest.txt" "$DSH_HOME/bundletest-dump.txt" "$DSH_HOME/bundletest.txt" <<'EXPECT'
import pathlib, sys

baseline, bundle, config, dump, boot = (pathlib.Path(path).read_text() for path in sys.argv[1:6])
must_not = [
    # the contour without the plugin must not see our providers
    ('baseline', baseline, 'browser-google registered: true'),
    ('baseline', baseline, 'browser-rendered registered: true'),
    # switching autostart off means nothing is spawned and no browser is reached
    ('plugintest', bundle, 'playwright-mcp servers under this harness: 1'),
    ('configtest', config, 'playwright-mcp servers under this harness: 1'),
    ('plugintest', bundle, 'browser-google search call: answered without an error'),
]
problems = [f'{where}: must not contain {line!r}' for where, text, line in must_not if line in text]

for where, text in (('plugintest', bundle), ('configtest', config)):
    for line in (
        'entry activated: true',
        'browser-google registered: true',
        'browser-rendered registered: true',
        'browser-google search call: WEB_PROVIDER_CONFIGURED_UNAVAILABLE',
        'playwright-mcp servers under this harness: 0',
    ):
        if line not in text:
            problems.append(f'{where}: missing {line!r}')

# The priority chain, judged on the running bridge rather than on a unit test of the resolver: the
# environment names 8941, the patch config names 8951 and two lanes, and the value that reaches
# the singleton is the one the web layer will actually use.
if 'endpoint: http://localhost:8941/mcp' not in bundle:
    problems.append('plugintest: the environment port was not honoured (8941 expected)')
if 'endpoint: http://localhost:8951/mcp' not in config:
    problems.append('configtest: the endpoint did not come from the patch config (8951 expected)')
if 'endpoint: http://localhost:9010/mcp' in config:
    problems.append('configtest: the environment port won over the patch config')
if 'lanes: 2' not in config:
    problems.append('configtest: the lane count did not come from the patch config (2 expected)')

# The rows a fresh install gets from the bundle alone, because the README promises the profile
# needs no edit. The values are asserted, not just the ids: the tool names the model sees are a
# function of `serverName`, and a row pointing at another port is dead without saying so.
for line in (
    '- id: web-browser\n  name: \'@rkfg/dsh-web-browser\'',
    '- id: web-browser-mcp\n  name: \'@deepseek-ai/dsh-mcp-client\'',
    'serverName: browser',
    'url: http://localhost:8931/mcp',
    'failOnStartupError: false',
):
    if line not in dump:
        problems.append(f'bundletest dump: the bundle layer does not insert {line!r}')
for line in ('failed to import', 'incompatible with dsh', 'cannot resolve'):
    if line in boot:
        problems.append(f'bundletest: the bundle alone does not boot ({line})')

# The token seam, judged on a running bridge. This composition carries no credentials store, so
# the environment has to answer and the entry must still mount; with no token at all the bridge
# says the extension has to be clicked, which is the safe fallback rather than an error.
if 'extension token: set (environment)' not in bundle:
    problems.append('plugintest: the environment token was not reported as the source')
if 'extension token: missing' not in config:
    problems.append('configtest: with no token the bridge did not ask for a Connect click')

print('no problems' if not problems else '\n'.join(problems))
sys.exit(1 if problems else 0)
EXPECT
expect_status=$?

exit $((unit_status || expect_status))
