#!/bin/bash
# run.sh <name> <cores> <memory> <mode…>: one throwaway container with no network, held to those cores.
d=/mnt/cache/frameleaf-editor-bench; n=$1; c=$2; m=$3; shift 3
for k in "$@"; do timeout 300 docker run --rm --name "editor-bench-$n" --network none --cpuset-cpus "$c" --memory "$m" -v $d:/w --entrypoint node frameleaf/frameleaf-server:latest --max-old-space-size=4096 /w/save.mjs "$k" /w 2>&1 | grep -v "swap limit"; done >> "$d/$n.log"; echo DONE >> "$d/$n.log"
