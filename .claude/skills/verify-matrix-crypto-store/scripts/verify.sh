#!/usr/bin/env bash
# Verify that the Matrix bot keeps its encryption account and keys.
#   verify.sh [checkout] [--self-test]
# checkout defaults to the one this skill is in. Needs Java 11+, Node 22+ and
# `pnpm install` done in the checkout.
set -euo pipefail

here=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
repo=$(cd "$here/../../../.." && pwd)
args=()
for arg in "$@"; do
  case $arg in
    --self-test) args+=("$arg") ;;
    -*) echo "usage: verify.sh [checkout] [--self-test]" >&2; exit 2 ;;
    *) repo=$(cd "$arg" && pwd) ;;
  esac
done

for file in src/channels/matrix.ts src/channels/matrix-idb-persist.ts; do
  [ -f "$repo/$file" ] || { echo "$repo has no $file: this branch doesn't carry the durable Matrix crypto store." >&2; exit 2; }
done
for dep in tsx better-sqlite3 fake-indexeddb @beeper/chat-adapter-matrix; do
  [ -e "$repo/node_modules/$dep" ] || { echo "$dep is not installed: run 'pnpm install --frozen-lockfile' in $repo." >&2; exit 2; }
done
java=${JAVA:-java}
command -v "$java" >/dev/null || { echo "Java 11 or later is needed (Fedora: sudo dnf install java-latest-openjdk-headless)." >&2; exit 2; }

# TLC 1.7.4, checked by hash, kept outside the repo. Set TLA2TOOLS to use your own copy.
sha=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
jar=${TLA2TOOLS:-${XDG_CACHE_HOME:-$HOME/.cache}/nanoclaw-verify/tla2tools-1.7.4.jar}
if [ ! -f "$jar" ]; then
  mkdir -p "$(dirname "$jar")"
  tmp=$(mktemp "$jar.XXXXXX")
  trap 'rm -f "$tmp"' EXIT
  curl -sSfL -o "$tmp" https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar
  mv "$tmp" "$jar"
fi
echo "$sha  $jar" | sha256sum -c --quiet - || { echo "$jar is not TLC 1.7.4." >&2; exit 2; }

LOG_LEVEL=fatal JAVA="$java" TLA2TOOLS="$jar" \
  exec "$repo/node_modules/.bin/tsx" "$here/verify.ts" "$repo" ${args[@]+"${args[@]}"}
