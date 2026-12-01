#!/bin/sh
set -eu
if [ "${CLOUDRON:-}" = 1 ]; then
    install -d -m 700 -o cloudron -g cloudron /var/lib/kerndesk
    if [ ! -f /app/data/env.sh ]; then
        cat > /app/data/env.sh <<'EOF'
# KernDesk optional Cloudron configuration (edit via Cloudron File Manager and restart).
# Values set via `cloudron env set` take precedence over defaults below.
: "${KERNDESK_EXECUTION:=browser}"
: "${KERNDESK_HOST_SLOTS:=1}"
: "${KERNDESK_HOST_MEMORY_MIB:=1280}"
: "${KERNDESK_HOST_CPUS:=2}"
: "${KERNDESK_IDLE_TIMEOUT_MS:=600000}"
: "${KERNDESK_ALLOW_PRIVATE_NETWORK:=0}"
export KERNDESK_EXECUTION KERNDESK_HOST_SLOTS KERNDESK_HOST_MEMORY_MIB KERNDESK_HOST_CPUS KERNDESK_IDLE_TIMEOUT_MS KERNDESK_ALLOW_PRIVATE_NETWORK
EOF
    fi
    # shellcheck disable=SC1091
    . /app/data/env.sh
    chown cloudron:cloudron /app/data /app/data/env.sh
    export NODE_COMPILE_CACHE=/tmp/node-compile-cache
fi
exec gosu cloudron /usr/local/bin/node /app/code/dist/server/index.js
