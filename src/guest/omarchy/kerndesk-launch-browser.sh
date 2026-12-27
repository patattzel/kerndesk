#!/bin/sh
exec chromium --ozone-platform=wayland --no-first-run "$@"
