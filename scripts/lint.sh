#!/usr/bin/env bash
# Static checks over the working tree: syntax, the manifests, the patch layer, and the two rules
# whose violation is invisible until a profile fails to boot. Nothing here needs the npm
# dependency tree or the harness CLI — only node and python3.
#
#   ./scripts/lint.sh
set -uo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
status=0

echo "### syntax"
for f in "$root"/packages/@rkfg/*/*.js "$root"/packages/@rkfg/*/*.mjs "$root"/test/*.js "$root"/test/*.mjs; do
  [[ -f $f ]] || continue
  node --check "$f" || { echo "syntax: $f" >&2; status=1; }
done
[[ $status -eq 0 ]] && echo "ok"

# The patch layer and the manifests are read by the harness and by npm, both of which fail the
# whole start on one bad character rather than on the offending line.
echo
echo "### YAML and JSON"
python3 - "$root" <<'PARSE'
import json, pathlib, sys
import yaml

root = pathlib.Path(sys.argv[1])
problems = []
for path in sorted(root.rglob('*.yml')) + sorted(root.rglob('*.yaml')):
    if '.git' in path.parts or 'node_modules' in path.parts:
        continue
    try:
        yaml.safe_load(path.read_text())
    except Exception as error:
        problems.append(f'{path.relative_to(root)}: {error}')
for path in sorted(root.rglob('*.json')):
    if 'node_modules' in path.parts or path.name == 'package-lock.json':
        continue
    try:
        json.loads(path.read_text())
    except Exception as error:
        problems.append(f'{path.relative_to(root)}: {error}')
print('no problems' if not problems else '\n'.join(problems))
sys.exit(1 if problems else 0)
PARSE
[[ $? -ne 0 ]] && status=1

# A secret and a debugging artifact have both been committed by accident before. `.token` holds
# the extension token, and the browser drops screenshots, dumps and its own log next to the
# plugin, where a careless `git add -A` finds them.
echo
echo "### secrets and artifacts in the tree"
python3 - "$root" <<'JUNK'
import fnmatch, pathlib, sys

root = pathlib.Path(sys.argv[1])
skip = {'.git', '.dsh-test', 'node_modules'}
patterns = ['.token', 'mounted.json', '*.log', '*.bak-*', '*.png', '*.jpeg', '*.jpg', '*.out']
problems = []
for path in sorted(root.rglob('*')):
    if not path.is_file() or skip & set(path.parts):
        continue
    if path.name == 'package-lock.json' or path.suffix == '.md':
        continue
    for pattern in patterns:
        if fnmatch.fnmatch(path.name, pattern):
            problems.append(f'{path.relative_to(root)}: a {pattern} artifact is in the tree')
            break
    if '.output' in path.parts:
        problems.append(f'{path.relative_to(root)}: inside the browser output directory')
print('no problems' if not problems else '\n'.join(problems))
sys.exit(1 if problems else 0)
JUNK
[[ $? -ne 0 ]] && status=1

# Every row of a bundle patch layer is resolved through the package's `exports` map. A relative
# name works only in a profile patch, where it means "a file next to this profile": in a bundle
# layer it points inside the installed package directory and breaks the moment npm lays the tree
# out differently. So the layer may name its own package and other packages, through exports keys
# that exist.
echo
echo "### patch layer resolves through exports"
python3 - "$root" <<'LAYER'
import json, pathlib, re, sys

root = pathlib.Path(sys.argv[1])
pkgdir = root / 'packages' / '@rkfg' / 'dsh-web-browser'
data = json.loads((pkgdir / 'package.json').read_text())
name, exports = data['name'], data.get('exports', {})
problems = []
rows = [row.strip("'\"") for row in re.findall(r'^\s*(?:-\s+|  )name:\s*(\S+)\s*$', (pkgdir / 'cordis.patch.yml').read_text(), re.M)]
for row in rows:
    if row.startswith('.'):
        problems.append(f"the patch layer names '{row}': a relative row resolves against the profile, not the package")
        continue
    if row != name and not row.startswith(name + '/'):
        continue  # another package's entry, resolved by its own manifest
    key = '.' if row == name else './' + row[len(name) + 1:]
    target = exports.get(key)
    if target is None:
        problems.append(f"the patch references {key}, but exports has no such key")
    elif not (pkgdir / target).is_file():
        problems.append(f"{key} -> {target}: the file does not exist")
if name not in rows:
    problems.append('the patch layer does not insert this package at all')
print('no problems' if not problems else '\n'.join(problems))
sys.exit(1 if problems else 0)
LAYER
[[ $? -ne 0 ]] && status=1

# Published code is English: comments, log lines and test output alike. Cyrillic is legitimate in
# the locale dictionaries, in the Russian README, and on a line marked `i18n-data` — a pattern
# that matches text a foreign service serves in the visitor's own UI language, where translating
# the literal would silently stop the match.
echo
echo "### language"
python3 - "$root" <<'LANG'
import pathlib, re, sys

root = pathlib.Path(sys.argv[1])
skip = {'.git', '.dsh-test', 'node_modules'}
cyrillic = re.compile(r'[\u0400-\u04ff]')
allowed_suffixes = ('.js', '.mjs', '.sh', '.yml', '.yaml', '.json', '.md', '.svg')
problems, marked = [], 0
for path in sorted(root.rglob('*')):
    if not path.is_file() or skip & set(path.parts):
        continue
    if path.name == 'README.ru.md' or 'locale' in path.parts:
        continue
    if path.suffix not in allowed_suffixes:
        continue
    try:
        lines = path.read_text().splitlines()
    except UnicodeDecodeError:
        continue
    for number, line in enumerate(lines, 1):
        if not cyrillic.search(line):
            continue
        if 'i18n-data' in line:
            marked += 1
            continue
        problems.append(f'{path.relative_to(root)}:{number}: {line.strip()[:70]}')
print(f'no problems ({marked} i18n-data lines kept)' if not problems else '\n'.join(problems))
sys.exit(1 if problems else 0)
LANG
[[ $? -ne 0 ]] && status=1

# A paragraph between the header separator and the body rows silently splits a Markdown table in
# two, and the rows then render as plain text.
echo
echo "### markdown tables"
python3 - "$root" <<'TABLE'
import pathlib, re, sys

root = pathlib.Path(sys.argv[1])
skip = {'.git', '.dsh-test', 'node_modules'}
separator = re.compile(r'^\|[\s:|-]+\|$')
problems = []
for path in sorted(root.rglob('*.md')):
    if skip & set(path.parts):
        continue
    lines = path.read_text().splitlines()
    start = None
    for number in range(len(lines) + 1):
        row = number < len(lines) and lines[number].lstrip().startswith('|')
        if row and start is None:
            start = number
        elif not row and start is not None:
            block = lines[start:number]
            if len(block) < 2 or not separator.match(block[1].strip()):
                problems.append(f'{path.relative_to(root)}:{start + 1}: a table block needs its header and separator')
            start = None
print('no problems' if not problems else '\n'.join(problems))
sys.exit(1 if problems else 0)
TABLE
[[ $? -ne 0 ]] && status=1

# The Russian docs address the reader with the plural form. The word forms below slipped in once;
# they are listed escaped so this file stays English.
echo
echo "### russian wording"
python3 - "$root" <<'WORDS'
import pathlib, re, sys

root = pathlib.Path(sys.argv[1])
skip = {'.git', '.dsh-test', 'node_modules'}
forbidden = [
    (re.compile(r'\b\u0442\u044b\b', re.I), 'informal address: address the reader with the plural form'),
    (re.compile(r'\b\u0442\u0432\u043e\u0439\b', re.I), 'informal address: address the reader with the plural form'),
    (re.compile(r'\b\u0442\u0435\u0431\u044f\b', re.I), 'informal address: address the reader with the plural form'),
    (re.compile(r'\b\u0434\u043e\u0431\u0430\u0432\u044c\b', re.I), 'imperative is informal: use the plural form'),
    (re.compile(r'\b\u0441\u043e\u0437\u0434\u0430\u0439\b', re.I), 'imperative is informal: use the plural form'),
    (re.compile(r'\b\u043f\u0440\u043e\u0432\u0435\u0440\u044c\b', re.I), 'imperative is informal: use the plural form'),
    (re.compile(r'\b\u043e\u0442\u043a\u0440\u043e\u0439\b', re.I), 'imperative is informal: use the plural form'),
    (re.compile(r'\b\u043d\u0430\u0436\u043c\u0438\b', re.I), 'imperative is informal: use the plural form'),
    (re.compile(r'\b\u0440\u0430\u0441\u043a\u043e\u043c\u043c\u0435\u043d\u0442\u0438\u0440\u0443\u0439\u0431', re.I), 'imperative is informal: use the plural form'),
    (re.compile(r'\b\u0437\u0430\u043f\u0443\u0441\u0442\u0438\b', re.I), 'imperative is informal: use the plural form'),
    (re.compile(r'\b\u0432\u044b\u0431\u0435\u0440\u0438\b', re.I), 'imperative is informal: use the plural form'),
]
problems = []
for path in sorted(root.rglob('*.ru.md')):
    if skip & set(path.parts):
        continue
    for number, line in enumerate(path.read_text().splitlines(), 1):
        for pattern, why in forbidden:
            if pattern.search(line):
                problems.append(f'{path.relative_to(root)}:{number}: {why}: {line.strip()[:60]}')
print('no problems' if not problems else '\n'.join(problems))
sys.exit(1 if problems else 0)
WORDS
[[ $? -ne 0 ]] && status=1

# `npm publish --workspace <name>` only finds a package when the root workspaces glob reaches it,
# so a moved directory has to stay inside the glob.
echo
echo "### workspace wiring"
python3 - "$root" <<'WS'
import glob, json, pathlib, sys

root = pathlib.Path(sys.argv[1])
patterns = json.loads((root / 'package.json').read_text()).get('workspaces', [])
covered = {str(pathlib.Path(match).resolve()) for pattern in patterns for match in glob.glob(str(root / pattern))}
found = {str(path.parent.resolve()): path.parent.name for path in root.glob('packages/**/package.json')}
problems = []
for directory, name in sorted(found.items()):
    if directory not in covered:
        problems.append(f'{pathlib.Path(directory).relative_to(root)} ({name}) is outside the workspaces globs {patterns}')
print('no problems' if not problems else '\n'.join(problems))
sys.exit(1 if problems else 0)
WS
[[ $? -ne 0 ]] && status=1

# The entry of a function plugin is the Loader four and nothing else: a fifth value freezes a test
# convenience into the published API, and a default export beside the four makes the loader
# discard the namespace.
echo
echo "### loader entry surface"
python3 - "$root" <<'ENTRY'
import pathlib, re, sys

root = pathlib.Path(sys.argv[1])
entry = root / 'packages' / '@rkfg' / 'dsh-web-browser' / 'index.js'
text = entry.read_text()
exports = sorted(set(re.findall(r'^export\s+(?:const|let|var|function|class|async function)\s+([A-Za-z_$][\w$]*)', text, re.M)))
problems = []
if exports != sorted(['Config', 'apply', 'inject', 'name']):
    problems.append(f'the entry exports {exports}, but a function plugin exports exactly name, inject, Config, apply')
if re.search(r'^export\s+default', text, re.M):
    problems.append('the entry has a default export beside the four, which makes the loader discard them')
# A helper a test needs stays inside the package: bridge.mjs is imported by relative path.
if not re.search(r"from '\./bridge\.mjs'", text):
    problems.append('the entry does not import ./bridge.mjs, so where do the heuristics live?')
print('no problems' if not problems else '\n'.join(problems))
sys.exit(1 if problems else 0)
ENTRY
[[ $? -ne 0 ]] && status=1

# The harness family is versioned per package: cordis, cosmokit and schemastery carry their own
# numbers, only dsh-* follow the harness release. A pin copied from the harness version does not
# exist in the registry, and `dsh plugin add` fails with ERR_PNPM_NO_MATCHING_VERSION. Every
# imported package must also be declared by the package that imports it. The registry is only
# consulted when it can be reached; the import check never is.
echo
echo "### dependency pins"
python3 - "$root" <<'DEPS'
import json, pathlib, re, subprocess, sys

root = pathlib.Path(sys.argv[1])
imported = re.compile(r"from '(@deepseek-ai/[a-z-]+|@modelcontextprotocol/[a-z]+|@playwright/[a-z]+)'")
problems, notes = [], []
cache = {}


def published(name, version):
    if (name, version) in cache:
        return cache[(name, version)]
    result = subprocess.run(['npm', 'view', name, 'versions', '--json'], capture_output=True, text=True, timeout=120)
    if result.returncode != 0:
        cache[(name, version)] = None
        return None
    try:
        versions = json.loads(result.stdout)
    except json.JSONDecodeError:
        cache[(name, version)] = None
        return None
    versions = versions if isinstance(versions, list) else [versions]
    cache[(name, version)] = version in versions
    return cache[(name, version)]


box = root / 'packages' / '@rkfg' / 'dsh-web-browser'
data = json.loads((box / 'package.json').read_text())
declared = dict(data.get('dependencies', {}))
peers = data.get('peerDependencies', {})
used = set()
for source in sorted(box.glob('*.js')) + sorted(box.glob('*.mjs')):
    used |= set(imported.findall(source.read_text()))
for name in sorted(used - set(declared) - set(peers)):
    problems.append(f'the package imports {name} but declares neither it as a dependency nor as a peer')
for name, version in sorted(declared.items()):
    answer = published(name, version)
    if answer is None:
        notes.append(f'{name}@{version} not checked (registry unavailable)')
    elif not answer:
        problems.append(f'{name}@{version} does not exist in the registry')
    if version in ('latest', 'next', '*') or version.startswith('^') or version.startswith('~'):
        problems.append(f'{name}@{version}: a plugin dependency must be pinned to an exact version')
for note in notes:
    print(f'note: {note}')
print('no problems' if not problems else '\n'.join(problems))
sys.exit(1 if problems else 0)
DEPS
[[ $? -ne 0 ]] && status=1

exit $status
