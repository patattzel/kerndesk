#!/bin/sh
set -eu
# Wait for init to flush the persistent disk and stop its processes.
trap 'exit 0' TERM
kill -USR1 1
while :; do sleep 1; done
