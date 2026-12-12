#!/usr/bin/env bash
# Copyright (c) 2026 Garry Tan. MIT License.
# One weekly Codex arm's tar (lanes/weekly-stable/README.md, step 2; pre-run change 6): gstack at <sha>, fetched at depth 1 as
# build.sh fetches it, installed by its own ./setup --host codex --no-browser in codex.Dockerfile (B2's Codex arm build) with
# Lane B's seeded long-time user and telemetry off, and tarred twice in the builder. B2's empty ~/.codex tar (cx-none) comes out
# beside it, byte for byte.
#
#   lanes/weekly-stable/build-codex.sh <candidate|stable> <sha> [out-dir]     default out-dir: ${WEEKLY_ARMS_DIR:-~/.capy/work/weekly/arms}
#
# Exit 0 built; 3 gstack's own ./setup failed (Sol's week is INCOMPLETE for that arm); 4 the pulls and downloads before
# ./setup failed, such as a Codex npm or base-image outage (Sol's week is INCOMPLETE, a final state); 1 anything else. ./setup's own exit code
# decides 3, never a build log: the one build runs codex.Dockerfile with its ./setup line writing its exit code to a file and
# the steps after it in a stage of their own whose shell skips each step when that code is not 0, so the build always exports
# the exit code of the one ./setup run, and the arm ships from that run. A step after a passing ./setup that fails writes its
# exit code beside the output, the steps after it skip, and the build exits 1, since those steps run gstack's own commands.
# The pulls and downloads before ./setup are a stage of their own, built first: only that stage failing, with docker and its
# buildx builder still working, exits 4; a builder that is no longer running after that failure (`docker buildx inspect`,
# bounded at 60 s) died mid-pull and exits 1. A later failure of the one build (an export to a full disk, say) exits 1 and can be built again. docker
# or buildx not working on this machine, or a buildx builder that does not start, is checked first and exits 1.
# It refuses an out-dir that already holds cx-<arm>.tar. Output, outside git: <out>/cx-<arm>.tar and .tar.gz, the tree at
# <out>/trees/cx-<arm>, <out>/cx-<arm>.fetch-pin.json, .files.tsv, .switches.tsv, .prompt-input.json, .pull.log and .build.log, and
# <out>/cx-none.tar.
# Needs docker with buildx, git and network access at build time.
set -euo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
ARM=${1:-} SHA=${2:-}
case "$ARM" in candidate|stable) ;; *) echo "usage: build-codex.sh <candidate|stable> <sha> [out-dir]" >&2; exit 1 ;; esac
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "usage: <sha> is a full 40-hex commit" >&2; exit 1; }
LABEL=cx-$ARM
VARS=$(cd "$ROOT" && bun -e 'import { GSTACK } from "./lanes/weekly-stable/pins.ts"; import { MARKERS } from "./lanes/test-first/arms.ts"; import { WEEKLY_SEED } from "./lanes/weekly-stable/arms.ts"; process.stdout.write([GSTACK.repo, MARKERS.join(" "), Object.entries(WEEKLY_SEED).map(([k, v]) => k + "=" + v).join(" ")].join("\n"))')
REPO=$(sed -n 1p <<<"$VARS") MARKERS=$(sed -n 2p <<<"$VARS") SEED=$(sed -n 3p <<<"$VARS")
DIR=${3:-${WEEKLY_ARMS_DIR:-$HOME/.capy/work/weekly/arms}}
OUT=$(mkdir -p "$DIR" && cd "$DIR" && pwd)
for f in "$OUT/$LABEL.tar" "$OUT/$LABEL.tar.gz"; do
  if [ -e "$f" ]; then echo "refusing: $f exists; build each week into an empty folder" >&2; exit 1; fi
done
SRC=$OUT/src-$LABEL CTX=$OUT/ctx-$LABEL EXP=$OUT/export-$LABEL
DF=$HERE/codex.Dockerfile SETUP_RUN='RUN cd /root/gstack && ./setup --host codex --no-browser' TAIL=$'FROM scratch AS out\nCOPY --from=build /out/ /'
at=$(grep -nxF "$SETUP_RUN" "$DF" | cut -d: -f1 || true) n=$(wc -l < "$DF")
if [[ ! "$at" =~ ^[0-9]+$ ]] || [ "$(sed -n "$((at - 1))p" "$DF")" != 'COPY --from=gstack . /root/gstack' ] || [ "$(tail -n 2 "$DF")" != "$TAIL" ]; then
  echo "refusing: codex.Dockerfile needs one line $SETUP_RUN right after its gstack COPY, and to end with its out stage" >&2; exit 1
fi

if ! docker info > /dev/null 2>&1 || ! docker buildx version > /dev/null 2>&1; then
  echo "E_WEEKLY_BUILD $LABEL $SHA: docker or buildx is not working on this machine; fix it and build again" >&2; exit 1
fi
if ! timeout -k 10 300 docker buildx inspect --bootstrap > /dev/null 2>&1; then
  echo "E_WEEKLY_BUILD $LABEL $SHA: docker's buildx builder does not start on this machine (docker buildx inspect --bootstrap failed or took over 300 s); fix it and build again" >&2; exit 1
fi

echo "== $LABEL: gstack at $SHA, depth 1"
rm -rf "$SRC" "$CTX" "$EXP"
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
{ head -n $((at - 2)) "$DF"; echo 'FROM build AS gstack-setup'; sed -n "$((at - 1))p" "$DF"
  echo 'RUN cd /root/gstack && { ./setup --host codex --no-browser; echo $? > /setup-exit; }'; echo 'FROM gstack-setup AS arm'
  echo 'SHELL ["/bin/bash", "-c", "read -r c < /setup-exit; if [ \"$c\" != 0 ] || [ -e /out/arm-step-exit ]; then mkdir -p /out; exit 0; fi; /bin/bash -o pipefail -c \"$1\" && exit 0; e=$?; mkdir -p /out; echo $e > /out/arm-step-exit", "arm-step"]'
  sed -n "$((at + 1)),$((n - 2))p" "$DF"; printf 'FROM scratch AS out\nCOPY --from=arm /out/ /\nCOPY --from=gstack-setup /setup-exit /\n'; } > "$CTX/Dockerfile"
if ! docker buildx build --progress=plain --no-cache --target build --output type=cacheonly "$CTX" > "$OUT/$LABEL.pull.log" 2>&1; then
  tail -40 "$OUT/$LABEL.pull.log"
  if ! docker info > /dev/null 2>&1; then echo "E_WEEKLY_BUILD $LABEL $SHA: docker stopped working during the build; fix it and build again" >&2; exit 1; fi
  inspect=$(timeout -k 10 60 docker buildx inspect 2>/dev/null) || inspect=""
  if ! grep -qE '^Status:[[:space:]]+running$' <<<"$inspect"; then
    echo "E_WEEKLY_BUILD $LABEL $SHA: docker's buildx builder stopped during the pulls (docker buildx inspect shows it not running, or took over 60 s); fix it and build again" >&2; exit 1
  fi
  echo "E_WEEKLY_BUILD $LABEL $SHA: the pulls and downloads before ./setup failed (BUILD_FAILED)" >&2
  exit 4
fi
if ! docker buildx build --progress=plain --no-cache --build-context gstack="$SRC" --build-arg ARM="$LABEL" --build-arg GSTACK_MARKERS="$MARKERS" \
  --build-arg GSTACK_SEED="$SEED" --target out --output type=local,dest="$EXP" "$CTX" > "$OUT/$LABEL.build.log" 2>&1; then
  tail -40 "$OUT/$LABEL.build.log"
  echo "E_WEEKLY_BUILD $LABEL $SHA: the build failed after its pulls and downloads passed; fix the cause and build again" >&2
  exit 1
fi
code=$(cat "$EXP/setup-exit" 2>/dev/null | tr -d '[:space:]' || true)
[[ "$code" =~ ^[0-9]+$ ]] || { echo "refusing: the build wrote no ./setup exit code" >&2; exit 1; }
if [ "$code" != 0 ]; then tail -40 "$OUT/$LABEL.build.log"; echo "SETUP_FAILED $LABEL $SHA: ./setup exited $code" >&2; exit 3; fi
if [ -e "$EXP/arm-step-exit" ]; then tail -40 "$OUT/$LABEL.build.log"; echo "E_WEEKLY_BUILD $LABEL $SHA: a step after ./setup exited $(tr -d '[:space:]' < "$EXP/arm-step-exit")" >&2; exit 1; fi
want="codex-cli $(cd "$ROOT" && bun -e 'import { CODEX } from "./lanes/weekly-stable/pins.ts"; process.stdout.write(CODEX.version)')"
got=$(tr -d '\n' < "$EXP/codex-version.txt")
[ "$got" = "$want" ] || { echo "refusing: the builder's Codex reports $got, not $want" >&2; exit 1; }
for ext in .tar .files.tsv .switches.tsv .prompt-input.json; do mv "$EXP/$LABEL$ext" "$OUT/$LABEL$ext"; done
if [ -e "$EXP/$LABEL.astra-prompt-input.json" ]; then
  mv "$EXP/$LABEL.astra-prompt-input.json" "$OUT/$LABEL.astra-prompt-input.json"
elif [ "${WEEKLY_REQUIRE_ASTRA_PROMPT_INPUT:-0}" = "1" ]; then
  echo "E_WEEKLY_BUILD $LABEL $SHA: missing $LABEL.astra-prompt-input.json from codex.Dockerfile" >&2
  exit 1
fi
if [ -e "$OUT/cx-none.tar" ]; then cmp "$EXP/cx-none.tar" "$OUT/cx-none.tar"; else mv "$EXP/cx-none.tar" "$OUT/cx-none.tar"; fi
rm -rf "$EXP" "$CTX" "$SRC"

echo "== $LABEL: the tree and the tar.gz"
rm -rf "$OUT/trees/$LABEL" && mkdir -p "$OUT/trees/$LABEL"
tar -xpf "$OUT/$LABEL.tar" -C "$OUT/trees/$LABEL"
gzip -n -6 -c "$OUT/$LABEL.tar" > "$OUT/$LABEL.tar.gz"
ls -l "$OUT/$LABEL.tar" "$OUT/$LABEL.tar.gz" "$OUT/cx-none.tar"
