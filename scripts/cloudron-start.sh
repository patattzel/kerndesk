#!/bin/sh
set -eu
if [ "${CLOUDRON:-}" = 1 ]; then
    install -d -m 700 -o cloudron -g cloudron /var/lib/kerndesk
    chown cloudron:cloudron /app/data
fi
exec gosu cloudron /usr/local/bin/node /app/code/dist/server/index.js
