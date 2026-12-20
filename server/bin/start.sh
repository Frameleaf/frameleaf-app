#!/usr/bin/env bash

# Suppress startup banner output for CLI invocations (including legacy alias).
QUIET_MODE=false
case "${1:-}" in
  frameleaf-admin | immich-admin)
    QUIET_MODE=true
    ;;
esac

log_startup() {
  if [ "$QUIET_MODE" = "false" ]; then
    echo "$@"
  fi
}

log_startup "Initializing Frameleaf ${FRAMELEAF_SOURCE_REF:-$IMMICH_SOURCE_REF}"

MIMALLOC_LIB="/usr/lib/$(arch)-linux-gnu/libmimalloc.so.3"
if [ -f "$MIMALLOC_LIB" ]; then
  export LD_PRELOAD="$MIMALLOC_LIB"
else
  echo "skipping libmimalloc - path not found $MIMALLOC_LIB"
fi

SERVER_HOME="$(readlink -f "$(dirname "$0")/..")"

read_file_and_export() {
  local file_var="$1"
  local target_var="$2"
  local file_path="${!file_var}"

  if [[ -z $file_path ]] && [[ -e "$CREDENTIALS_DIRECTORY/$target_var" ]]; then
    file_path="${CREDENTIALS_DIRECTORY}/${target_var}"
  fi

  if [[ -n $file_path ]]; then
    local secret_value
    secret_value="$(< "$file_path")"
    export "$target_var"="$secret_value"
    # Preserve resolved credential file path (including systemd fallback) for recovery checks.
    export "$file_var"="$file_path"
  fi
}

for db_var in DB_URL DB_HOSTNAME DB_DATABASE_NAME DB_USERNAME DB_PASSWORD; do
  read_file_and_export "${db_var}_FILE" "$db_var"
done

if CPU_CORES="${CPU_CORES:=$(get-cpus.sh 2>/dev/null)}"; then
  log_startup "Detected CPU Cores: $CPU_CORES"
  if [ "$CPU_CORES" -gt 4 ]; then
    export UV_THREADPOOL_SIZE="$CPU_CORES"
  fi
else
  log_startup "skipping get-cpus.sh - not found in PATH or failed: using default UV_THREADPOOL_SIZE"
fi

ENTRYPOINT="${SERVER_HOME}/dist/main.js"
if [ ! -f "$ENTRYPOINT" ]; then
  echo "Error: ${ENTRYPOINT} not found"
  if [ "${FRAMELEAF_ENV:-$IMMICH_ENV}" = "development" ]; then
    echo "You may need to build the server first."
  fi
  exit 1
fi

if [ "$QUIET_MODE" = "true" ]; then
  exec node --no-warnings "$ENTRYPOINT" "$@"
else
  exec node "$ENTRYPOINT" "$@"
fi
