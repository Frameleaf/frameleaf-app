#!/bin/sh

set -eu

EFFECTIVE_LOG_LEVEL="${FRAMELEAF_LOG_LEVEL:-${IMMICH_LOG_LEVEL:-info}}"

emit_debug() {
    case "$EFFECTIVE_LOG_LEVEL" in
        debug | verbose)
            echo "DEBUG: $1" >&2
            ;;
    esac
}

cpu_quota=""
cpu_period=""

if [ -f /sys/fs/cgroup/cgroup.controllers ]; then
    emit_debug "cgroup v2 detected."
    if [ -f /sys/fs/cgroup/cpu.max ]; then
        read -r cpu_quota cpu_period </sys/fs/cgroup/cpu.max
        if [ "$cpu_quota" = "max" ]; then
            emit_debug "No CPU limits set."
            cpu_quota=""
            cpu_period=""
        fi
    else
        emit_debug "/sys/fs/cgroup/cpu.max not found."
    fi
else
    emit_debug "cgroup v1 detected."
    if [ -f /sys/fs/cgroup/cpu/cpu.cfs_quota_us ] && [ -f /sys/fs/cgroup/cpu/cpu.cfs_period_us ]; then
        cpu_quota=$(cat /sys/fs/cgroup/cpu/cpu.cfs_quota_us)
        cpu_period=$(cat /sys/fs/cgroup/cpu/cpu.cfs_period_us)
        if [ "$cpu_quota" = "-1" ]; then
            emit_debug "No CPU limits set."
            cpu_quota=""
            cpu_period=""
        fi
    else
        emit_debug "/sys/fs/cgroup/cpu/cpu.cfs_quota_us or /sys/fs/cgroup/cpu/cpu.cfs_period_us not found."
    fi
fi

if [ -n "$cpu_quota" ] && [ -n "$cpu_period" ]; then
    detected_cpus=$((cpu_quota / cpu_period))
    if [ "$detected_cpus" -lt 1 ]; then
        detected_cpus=1
    fi
else
    detected_cpus=$(grep -c '^processor' /proc/cpuinfo)
fi

echo "$detected_cpus"
