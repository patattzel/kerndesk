#!/usr/bin/env bash
set -euo pipefail

# Container-safe uwsm / uwsm-app shim (Cloudron containers run without systemd --user).
# Translates `uwsm-app [opts] [--] <cmd|app.desktop> [args...]` and
# `uwsm app [opts] [--] <cmd|app.desktop> [args...]` into direct execution.

if [ "${1:-}" = "app" ]; then
  shift
fi

# Strip uwsm options until `--` or first positional argument.
while [ "$#" -gt 0 ]; do
  case "$1" in
    --)
      shift
      break
      ;;
    -s|-t|-d|-a|-p|-u|--slice|--scope|--description|--app-id|--unit-name|--dir)
      shift 2 2>/dev/null || shift
      ;;
    -s=*|-t=*|-d=*|-a=*|-p=*|-u=*|--slice=*|--scope=*|--description=*|--app-id=*|--unit-name=*|--dir=*)
      shift
      ;;
    -S|-T|-h|--help|--silent|--wait)
      shift
      ;;
    -*)
      shift
      ;;
    *)
      break
      ;;
  esac
done

if [ "$#" -eq 0 ]; then
  exit 0
fi

TARGET="$1"
shift

# If passed a .desktop ID (e.g. chromium.desktop or folio.desktop), resolve its Exec= line.
if [[ "${TARGET}" == *.desktop ]] && [ ! -x "${TARGET}" ]; then
  DESKTOP_FILE=""
  IFS=':' read -ra DIRS <<< "${XDG_DATA_HOME:-${HOME}/.local/share}:${XDG_DATA_DIRS:-/usr/local/share:/usr/share}"
  for dir in "${DIRS[@]}"; do
    if [ -f "${dir}/applications/${TARGET}" ]; then
      DESKTOP_FILE="${dir}/applications/${TARGET}"
      break
    fi
  done

  if [ -n "${DESKTOP_FILE}" ]; then
    EXEC_LINE=$(grep -m1 '^Exec=' "${DESKTOP_FILE}" | sed 's/^Exec=//')
    # Strip XDG desktop entry field codes (%u, %U, %f, %F, %i, %c, %k, etc.)
    EXEC_CLEAN=$(printf '%s' "${EXEC_LINE}" | sed -E 's/%[fFuUdDnNickvm]//g')
    IS_TERM=$(grep -m1 '^Terminal=true' "${DESKTOP_FILE}" || true)
    if [ -n "${IS_TERM}" ]; then
      exec foot -e sh -c "${EXEC_CLEAN}"
    else
      exec sh -c "exec ${EXEC_CLEAN}"
    fi
  fi
fi

exec "${TARGET}" "$@"
