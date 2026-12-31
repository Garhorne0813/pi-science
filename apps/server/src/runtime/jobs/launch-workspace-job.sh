#!/bin/sh
# The supervisor registers this process group before opening the gate.
IFS= read -r start && [ "$start" = start ] || exit 125
exec "$@" < /dev/null
