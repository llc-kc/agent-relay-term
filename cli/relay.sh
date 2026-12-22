#!/bin/sh
base=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ELECTRON_RUN_AS_NODE=1 exec "$base/../../agent-relay-term" "$base/relay.cjs" "$@"
