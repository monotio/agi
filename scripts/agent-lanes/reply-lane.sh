#!/bin/sh
# Resumes a stopped lane's recorded session in its worktree with its preset.
exec sh "$(dirname "$0")/run-lane.sh" --reply "$@"
