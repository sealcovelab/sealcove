#!/usr/bin/env bash
# Builds @sealcove/core, @sealcove/sdk and @sealcove/mcp for npm and packs them (nothing is published here).
# Usage: scripts/ops/pack-npm.sh [--out DIR]    (default: a fresh temp dir; the tarball paths are printed on stdout, one per line)
#
# Inside the monorepo the packages point `main`/`types` at TypeScript source and depend on each other as `workspace:*`,
# so tests, typecheck and the app/API builds resolve src directly. A published package needs the opposite, so each package
# is copied into a staging dir, built there (each package's own `build` script: bun build for ESM JS, tsc for .d.ts), and only
# the staged package.json is rewritten: main/types/exports/bin -> dist, `workspace:*` -> the exact current version, `scripts` removed.
# The repo's package.json files are never touched. Order matters: sdk's and mcp's declarations are checked against the staged
# core/sdk dist (see `paths` in their tsconfig.build.json).
set -Eeuo pipefail
SRC="$(cd "$(dirname "$0")/../.." && pwd)"
PKGS=(core sdk mcp)

OUT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --out) OUT="${2:?--out needs a directory}"; shift 2 ;;
    -h|--help) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[ -n "$OUT" ] || OUT="$(mktemp -d -t sealcove-npm-XXXXXX)"
mkdir -p "$OUT"; OUT="$(cd "$OUT" && pwd)"

[ -f "$SRC/LICENSE" ] || { echo "missing $SRC/LICENSE: every tarball ships it" >&2; exit 1; }
command -v bun >/dev/null || { echo "bun is required (build)" >&2; exit 1; }
command -v npm >/dev/null || { echo "npm is required (pack)" >&2; exit 1; }

STAGE="$(mktemp -d -t sealcove-stage-XXXXXX)"
trap 'rm -rf "$STAGE"' EXIT
# stage dirs are siblings (core, sdk, mcp) like packages/, so the relative `paths` in tsconfig.build.json resolve the same way;
# third-party modules and the compiler come from the repo's install
ln -s "$SRC/node_modules" "$STAGE/node_modules"
export PATH="$SRC/node_modules/.bin:$PATH"
# never read the operator's ~/.npmrc (it may hold a token); packing needs no registry
: > "$STAGE/npmrc"
export NPM_CONFIG_USERCONFIG="$STAGE/npmrc" NPM_CONFIG_GLOBALCONFIG=/dev/null

for p in "${PKGS[@]}"; do
  mkdir "$STAGE/$p"
  cp -r "$SRC/packages/$p/src" "$SRC/packages/$p/package.json" "$SRC/packages/$p/tsconfig.build.json" "$SRC/packages/$p/README.md" "$STAGE/$p/"
  cp "$SRC/LICENSE" "$STAGE/$p/LICENSE"
  # a dependency only one package declares is installed under that package, not at the root
  [ ! -d "$SRC/packages/$p/node_modules" ] || ln -s "$SRC/packages/$p/node_modules" "$STAGE/$p/node_modules"
  echo "== build @sealcove/$p" >&2
  (cd "$STAGE/$p" && bun run build >&2)
done

# tsc keeps the `.ts` extension of relative imports in declarations; consumers resolve the built `.js` siblings
for p in core sdk; do sed -i -E 's#(from "\./[^"]+)\.ts"#\1.js"#; s#(import\("\./[^"]+)\.ts"\)#\1.js")#' "$STAGE/$p"/dist/*.d.ts; done
! grep -lE '\.ts"' "$STAGE"/core/dist/*.d.ts "$STAGE"/sdk/dist/*.d.ts || { echo "declarations still import .ts files" >&2; exit 1; }

# the MCP entry is a bin: Node users run it through its shebang, so it must name node (the source names bun) and be executable
BIN="$STAGE/mcp/dist/index.js"
[ "$(head -c2 "$BIN")" = "#!" ] || { echo "built mcp entry lost its shebang" >&2; exit 1; }
sed -i '1s|^#!.*|#!/usr/bin/env node|' "$BIN"
chmod 755 "$BIN"

STAGE="$STAGE" SRC="$SRC" bun -e '
const { STAGE, SRC } = process.env;
const names = ["core", "sdk", "mcp"];
const read = async (f) => JSON.parse(await Bun.file(f).text());
const versions = Object.fromEntries(await Promise.all(names.map(async (n) => { const p = await read(`${SRC}/packages/${n}/package.json`); return [p.name, p.version]; })));
for (const n of names) {
  const file = `${STAGE}/${n}/package.json`;
  const pkg = await read(file);
  delete pkg.scripts; // a published package runs nothing at install time
  if (pkg.bin) pkg.bin = Object.fromEntries(Object.keys(pkg.bin).map((k) => [k, "dist/index.js"]));
  else {
    pkg.main = "./dist/index.js";
    pkg.types = "./dist/index.d.ts";
    pkg.exports = { ".": { types: "./dist/index.d.ts", import: "./dist/index.js", default: "./dist/index.js" }, "./package.json": "./package.json" };
  }
  for (const [dep, range] of Object.entries(pkg.dependencies ?? {})) {
    if (!String(range).startsWith("workspace:")) continue;
    const v = versions[dep];
    if (!v) throw new Error(`${pkg.name}: ${dep} is not a workspace package`);
    pkg.dependencies[dep] = v; // exact: the three packages are released together
  }
  if (JSON.stringify(pkg).includes("workspace:")) throw new Error(`${pkg.name}: workspace: range left in staged package.json`);
  await Bun.write(file, JSON.stringify(pkg, null, 2) + "\n");
}
'

for p in "${PKGS[@]}"; do
  echo "== pack @sealcove/$p (file list)" >&2
  (cd "$STAGE/$p" && npm pack --dry-run --ignore-scripts >&2)
  (cd "$STAGE/$p" && npm pack --ignore-scripts --pack-destination "$OUT" --silent >/dev/null)
done
ls "$OUT"/sealcove-*.tgz
