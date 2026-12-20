#!/usr/bin/env bash
# shellcheck source=container-common.sh
# shellcheck disable=SC1091
source /frameleaf-devcontainer/container-common.sh || exit $?

export CI=1
log "Preparing Frameleaf API server"
run_cmd pnpm --filter frameleaf install || exit $?

cd "${FRAMELEAF_WORKSPACE}/server" || {
  log "Frameleaf server directory not found under ${FRAMELEAF_WORKSPACE}"
  exit 1
}

log "Starting Frameleaf API server"
while true; do
  run_cmd pnpm --filter frameleaf exec nest start --debug "0.0.0.0:9230" --watch
  log "API server exited with status $?; restarting in 3s"
  sleep 3
done
