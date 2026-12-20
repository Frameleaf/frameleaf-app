#!/usr/bin/env bash
export FRAMELEAF_PORT="${DEV_SERVER_PORT:-2283}"
export DEV_PORT="${DEV_PORT:-3000}"
export FRAMELEAF_WORKSPACE="${FRAMELEAF_WORKSPACE:-/usr/src/app}"

FRAMELEAF_DEVCONTAINER_LOG="${HOME}/frameleaf-devcontainer.log"

log() {
  local stamp
  stamp="$(date '+%Y-%m-%d %H:%M:%S')"
  printf '%s\n' "$*"
  printf '[%s] %s\n' "$stamp" "$*" >>"$FRAMELEAF_DEVCONTAINER_LOG"
}

run_cmd() {
  mkdir -p "$(dirname "$FRAMELEAF_DEVCONTAINER_LOG")"
  log "$*"
  "$@" 2>&1 | tee >(while IFS= read -r line; do
    printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$line" >>"$FRAMELEAF_DEVCONTAINER_LOG"
  done)
  return "${PIPESTATUS[0]}"
}

log "Frameleaf workspace: ${FRAMELEAF_WORKSPACE}"
