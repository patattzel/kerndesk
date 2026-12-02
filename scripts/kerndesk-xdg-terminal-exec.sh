#!/usr/bin/env bash
set -euo pipefail

# Container-friendly xdg-terminal-exec shim backed by Foot so Omarchy 4.6
# TUI launchers (Activity Monitor / btop, Neovim, Lazygit, etc.) always work.

DIR=""
APP_ID=""
TITLE=""
CMD=()

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dir=*)
      DIR="${1#--dir=}"
      shift
      ;;
    --dir)
      DIR="${2:-}"
      shift 2 2>/dev/null || shift
      ;;
    --app-id=*)
      APP_ID="${1#--app-id=}"
      shift
      ;;
    --app-id)
      APP_ID="${2:-}"
      shift 2 2>/dev/null || shift
      ;;
    --title=*)
      TITLE="${1#--title=}"
      shift
      ;;
    --title)
      TITLE="${2:-}"
      shift 2 2>/dev/null || shift
      ;;
    -e|--)
      shift
      CMD=("$@")
      break
      ;;
    -*)
      shift
      ;;
    *)
      CMD=("$@")
      break
      ;;
  esac
done

ARGS=()
[ -n "${DIR}" ] && ARGS+=(--working-directory="${DIR}")
[ -n "${APP_ID}" ] && ARGS+=(--app-id="${APP_ID}")
[ -n "${TITLE}" ] && ARGS+=(--title="${TITLE}")

if [ "${#CMD[@]}" -gt 0 ]; then
  exec foot "${ARGS[@]}" -e "${CMD[@]}"
else
  exec foot "${ARGS[@]}"
fi
