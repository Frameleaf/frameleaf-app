#!/bin/sh
set -eu
umask 077
: "${MANAGER_DATA:?Mount a private host state folder at the same absolute path}"
# On TrueNAS, verify the target pool is mounted before creating MANAGER_DATA so a mistyped pool name
# never writes manager.lock onto the host boot disk under /mnt.
if [ "${MANAGER_PLATFORM:-}" = "truenas" ] && [ -r /run/frameleaf-host/mountinfo ]; then
  case "$MANAGER_DATA" in
    /mnt/*/*)
      pool="/mnt/$(printf '%s' "${MANAGER_DATA#/mnt/}" | cut -d/ -f1)"
      if ! awk -v target="$pool" '$5 == target { found=1; exit } END { exit !found }' /run/frameleaf-host/mountinfo; then
        printf 'MANAGER_DATA is %s, whose pool %s is not mounted. Set MANAGER_DATA to an imported pool and restart.\n' "$MANAGER_DATA" "$pool" >&2
        exit 1
      fi
      ;;
  esac
fi
mkdir -p "$MANAGER_DATA"
# A second Manager sharing this state directory cannot invalidate the live owner's journal.
set -- flock --nonblock "$MANAGER_DATA/manager.lock" node /app/manager/build/main.js
# HexOS and TrueNAS custom apps cannot drop capabilities or set no-new-privileges (FL-1111).
# While Manager still holds CAP_SETPCAP, keep only what the Unraid and TrueNAS installers grant.
caps=$(sed -n 's/^CapEff:[[:space:]]*//p' /proc/self/status)
if [ $((0x$caps & 0x100)) -ne 0 ]; then
  set -- setpriv --bounding-set -all,+chown,+dac_override,+fowner --inh-caps -all --no-new-privs "$@"
fi
exec "$@"
