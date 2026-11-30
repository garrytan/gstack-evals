#!/usr/bin/env bash
# Copyright (c) 2026 Garry Tan. MIT License.
# One weekly Codex arm's tar (lanes/weekly-stable/README.md, step 2; pre-run change 6): gstack at <sha>, fetched at depth 1 as
# build.sh fetches it, installed by its own ./setup --host codex --no-browser in codex.Dockerfile (B2's Codex arm build) with
# Lane B's seeded long-time user and telemetry off, and tarred twice in the builder. B2's empty ~/.codex tar (cx-none) comes out
# beside it, byte for byte.
#
#   lanes/weekly-stable/build-codex.sh <candidate|stable> <sha> [out-dir]     default out-dir: ${WEEKLY_ARMS_DIR:-~/.capy/work/weekly/arms}
#
# Exit 0 built; 3 gstack's own ./setup failed (Sol's week is INCOMPLETE for that arm); 1 anything else. ./setup's own exit code
# decides 3, never a build log: the build runs codex.Dockerfile with its ./setup line writing its exit code to a file and the
# steps after it in a stage of their own, so the arm ships from the one ./setup run whose exit code was read. When that build
# fails, a status build of the lines down to ./setup reruns it alone and reads its exit code. It refuses an out-dir that
# already holds cx-<arm>.tar. Output, outside git: <out>/cx-<arm>.tar and .tar.gz, the tree at <out>/trees/cx-<arm>,
# <out>/cx-<arm>.fetch-pin.json, .files.tsv, .switches.tsv, .prompt-input.json and .build.log (.setup.log after a failed
# build), and <out>/cx-none.tar.
# Needs docker with buildx, git and network access at build time.
set -euo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
ARM=${1:-} SHA=${2:-}
case "$ARM" in candidate|stable) ;; *) echo "usage: build-codex.sh <candidate|stable> <sha> [out-dir]" >&2; exit 1 ;; esac
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "usage: <sha> is a full 40-hex commit" >&2; exit 1; }
LABEL=cx-$ARM
VARS=$(cd "$ROOT" && bun -e 'import { GSTACK } from "./lanes/weekly-stable/pins.ts"; import { MARKERS, SEED } from "./lanes/test-first/arms.ts"; process.stdout.write([GSTACK.repo, MARKERS.join(" "), Object.entries(SEED).map(([k, v]) => k + "=" + v).join(" ")].join("\n"))')
REPO=$(sed -n 1p <<<"$VARS") MARKERS=$(sed -n 2p <<<"$VARS") SEED=$(sed -n 3p <<<"$VARS")
DIR=${3:-${WEEKLY_ARMS_DIR:-$HOME/.capy/work/weekly/arms}}
OUT=$(mkdir -p "$DIR" && cd "$DIR" && pwd)
for f in "$OUT/$LABEL.tar" "$OUT/$LABEL.tar.gz"; do
  if [ -e "$f" ]; then echo "refusing: $f exists; build each week into an empty folder" >&2; exit 1; fi
done
SRC=$OUT/src-$LABEL CTX=$OUT/ctx-$LABEL EXP=$OUT/export-$LABEL STATUS=$OUT/status-$LABEL
DF=$HERE/codex.Dockerfile SETUP_RUN='RUN cd /root/gstack && ./setup --host codex --no-browser' TAIL=$'FROM scratch AS out\nCOPY --from=build /out/ /'
at=$(grep -nxF "$SETUP_RUN" "$DF" | cut -d: -f1 || true) n=$(wc -l < "$DF")
if [[ ! "$at" =~ ^[0-9]+$ ]] || [ "$(tail -n 2 "$DF")" != "$TAIL" ]; then echo "refusing: codex.Dockerfile needs one line $SETUP_RUN and to end with its out stage" >&2; exit 1; fi

echo "== $LABEL: gstack at $SHA, depth 1"
rm -rf "$SRC" "$CTX" "$EXP" "$STATUS"
git init -q "$SRC"
git -C "$SRC" fetch -q --depth 1 "$REPO" "$SHA"
git -C "$SRC" checkout -q FETCH_HEAD
rm -f "$SRC/.git/FETCH_HEAD"
head=$(git -C "$SRC" rev-parse HEAD)
test "$head" = "$SHA"
count=$(git -C "$SRC" rev-list --all --count)
remotes=$(git -C "$SRC" remote | wc -l | tr -d ' ')
if [ "$count" != 1 ] || [ "$remotes" != 0 ] || [ -e "$SRC/.git/FETCH_HEAD" ]; then
  echo "refusing: the fetched tree holds $count commits and $remotes remotes; the depth-1 fetch must bring one commit and no remote" >&2; exit 1
fi
a1=$(git -C "$SRC" archive --format=tar "$SHA" | sha256sum | cut -d' ' -f1)
a2=$(git -C "$SRC" archive --format=tar "$SHA" | sha256sum | cut -d' ' -f1)
test "$a1" = "$a2"
version=$(cat "$SRC/VERSION" 2>/dev/null | tr -d '[:space:]' || true)
git -C "$SRC" -c pack.threads=1 repack -a -d -F -q
printf '{"arm":"%s","repo":"%s","sha":"%s","head":"%s","version":"%s","rev_list_all":%s,"remotes":%s,"method":"git init; git fetch --depth 1 <repo> <sha>; git checkout FETCH_HEAD; rm .git/FETCH_HEAD","git_archive_sha256":"%s"}\n' \
  "$LABEL" "$REPO" "$SHA" "$head" "$version" "$count" "$remotes" "$a1" > "$OUT/$LABEL.fetch-pin.json"

echo "== $LABEL: ./setup --host codex --no-browser in docker"
mkdir -p "$CTX"
{ head -n $((at - 1)) "$DF"; echo 'RUN cd /root/gstack && { ./setup --host codex --no-browser; echo $? > /setup-exit; }'; echo 'FROM build AS arm'
  sed -n "$((at + 1)),$((n - 2))p" "$DF"; printf 'FROM scratch AS out\nCOPY --from=arm /out/ /\nCOPY --from=build /setup-exit /\nFROM scratch AS setup-status\nCOPY --from=build /setup-exit /\n'; } > "$CTX/Dockerfile"
setup_failed() { tail -40 "$1"; echo "SETUP_FAILED $LABEL $SHA: ./setup exited $2" >&2; exit 3; }
if ! docker buildx build --progress=plain --no-cache --build-context gstack="$SRC" --build-arg ARM="$LABEL" --build-arg GSTACK_MARKERS="$MARKERS" \
  --build-arg GSTACK_SEED="$SEED" --target out --output type=local,dest="$EXP" "$CTX" > "$OUT/$LABEL.build.log" 2>&1; then
  tail -40 "$OUT/$LABEL.build.log"
  echo "== $LABEL: the build failed; ./setup alone, for its exit code"
  docker buildx build --progress=plain --no-cache --build-context gstack="$SRC" --target setup-status --output type=local,dest="$STATUS" "$CTX" > "$OUT/$LABEL.setup.log" 2>&1 || exit 1
  code=$(cat "$STATUS/setup-exit" 2>/dev/null | tr -d '[:space:]' || true)
  [[ "$code" =~ ^[1-9][0-9]*$ ]] && setup_failed "$OUT/$LABEL.setup.log" "$code"
  exit 1
fi
code=$(cat "$EXP/setup-exit" 2>/dev/null | tr -d '[:space:]' || true)
[[ "$code" =~ ^[0-9]+$ ]] || { echo "refusing: the build wrote no ./setup exit code" >&2; exit 1; }
[ "$code" = 0 ] || setup_failed "$OUT/$LABEL.build.log" "$code"
want="codex-cli $(cd "$ROOT" && bun -e 'import { CODEX } from "./lanes/weekly-stable/pins.ts"; process.stdout.write(CODEX.version)')"
got=$(tr -d '\n' < "$EXP/codex-version.txt")
[ "$got" = "$want" ] || { echo "refusing: the builder's Codex reports $got, not $want" >&2; exit 1; }
for ext in .tar .files.tsv .switches.tsv .prompt-input.json; do mv "$EXP/$LABEL$ext" "$OUT/$LABEL$ext"; done
if [ -e "$OUT/cx-none.tar" ]; then cmp "$EXP/cx-none.tar" "$OUT/cx-none.tar"; else mv "$EXP/cx-none.tar" "$OUT/cx-none.tar"; fi
rm -rf "$EXP" "$CTX" "$SRC"

echo "== $LABEL: the tree and the tar.gz"
rm -rf "$OUT/trees/$LABEL" && mkdir -p "$OUT/trees/$LABEL"
tar -xpf "$OUT/$LABEL.tar" -C "$OUT/trees/$LABEL"
gzip -n -6 -c "$OUT/$LABEL.tar" > "$OUT/$LABEL.tar.gz"
ls -l "$OUT/$LABEL.tar" "$OUT/$LABEL.tar.gz" "$OUT/cx-none.tar"
