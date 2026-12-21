#!/usr/bin/env bash
# shellcheck source=container-common.sh
# shellcheck disable=SC1091
source /frameleaf-devcontainer/container-common.sh || exit $?

export CI=1
log "Preparing Frameleaf web workspace"
run_cmd pnpm --filter @frameleaf/sdk install || exit $?
run_cmd pnpm --filter @frameleaf/sdk build || exit $?
run_cmd pnpm --filter @frameleaf/plugin-sdk install || exit $?
run_cmd pnpm --filter @frameleaf/plugin-sdk build || exit $?
run_cmd pnpm --filter frameleaf-web install || exit $?

cd "${FRAMELEAF_WORKSPACE}/web" || {
  log "Frameleaf web directory not found under ${FRAMELEAF_WORKSPACE}"
  exit 1
}

until curl --output /dev/null --silent --head --fail "http://127.0.0.1:${FRAMELEAF_PORT}/api/server/ping"; do
  log "Waiting for Frameleaf API server on port ${FRAMELEAF_PORT}"
  sleep 1
done

log "Starting Frameleaf web dev server"
while true; do
  run_cmd pnpm --filter frameleaf-web exec vite dev --host 0.0.0.0 --port "${DEV_PORT}"
  log "Web dev server exited with status $?; restarting in 3s"
  sleep 3
done
