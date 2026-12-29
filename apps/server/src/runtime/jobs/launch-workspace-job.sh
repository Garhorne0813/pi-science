#!/bin/sh
# Fence this process group before handing it to the workload.
node=$1
loader=$2
entry=$3
activity_path=$4
activity_id=$5
shift 5

if [ -n "$loader" ]; then
  "$node" --import "$loader" "$entry" "$activity_path" "$activity_id" "$$" || exit 125
else
  "$node" "$entry" "$activity_path" "$activity_id" "$$" || exit 125
fi

exec "$@"
