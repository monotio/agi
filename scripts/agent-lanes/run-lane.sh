#!/bin/sh
# Starts a detached lane agent from a fixed preset, or resumes one with --reply.
# The usage text is the contract; docs/agent-lanes.md explains the presets.
# No free-form command input exists.
set -eu
umask 077

presets='sol-low sol-medium sol-high sol-xhigh sol-max astra-high astra-xhigh astra-max carbon-low carbon-medium carbon-high neon-low neon-medium neon-high neon-xhigh helium-low helium-medium helium-high helium-xhigh opus-low opus-medium opus-high opus-xhigh opus-max fable-low fable-medium fable-high fable-xhigh fable-max agy-opus-low agy-opus-medium agy-opus-high agy-sonnet-high swe21-high swe21-xhigh swe21-max kimi-high kimi-max'
usage="Usage: npm run lane:run -- [--wait] [--rerun] [--read-only | --restricted] <name> <preset> <brief.md> [worktree]
  Presets: $presets
  <brief.md> must be a readable file under <primary>/.local/ (AGI_LANE_NOTES_DIR overrides the notes root, default <primary>/.local/agent-lanes).
  <worktree> defaults to <lanes>/<name> (AGI_LANES_DIR, default ~/repos/agi-wt), which must be on branch lane/<name>.
  An explicit <worktree> may be any directory on any branch. One live run per lane name.
  --read-only restricts Sol/Astra to the Codex read-only sandbox and saves its final reply to reports/<name>.md.
  --restricted runs Sol/Astra with workspace writes and no approval prompts, and saves the final reply.
  Log: <notes>/reports/<name>.log (refused if it exists; --rerun archives stopped runs). Pid: <notes>/pids/<name>.pid.
  --wait blocks until the agent exits and returns its status.
  npm run lane:reply -- [--wait] <name> \"<message>\" resumes a stopped lane's recorded session.
  npm run lane:stop -- <name> stops a running lane's whole process tree."

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

script_dir=$(cd "$(dirname "$0")" && pwd -P)
reply=0
if [ "${1:-}" = --reply ]; then
  reply=1
  shift
  usage='Usage: npm run lane:reply -- [--wait] <name> "<message>"
  Resumes a stopped lane'"'"'s recorded session in its worktree with its preset, appending to its log.
  A running lane, or one without a recorded session id, is refused.
  Each reply is recorded with its UTC time and run number in <notes>/inbox/<name>.sent.md.'
fi

wait_for_exit=0
rerun=0
mode=default
while [ "$#" -gt 0 ]; do
  case "$1" in
    --wait) wait_for_exit=1 ;;
    --rerun) rerun=1 ;;
    --read-only | --restricted)
      [ "$mode" = default ] || fail 'Choose one sandbox mode.'
      case "$1" in --read-only) mode=read-only ;; --restricted) mode=workspace-write ;; esac
      ;;
    *) break ;;
  esac
  shift
done
if [ "$reply" -eq 0 ]; then
  if [ "$#" -lt 3 ] || [ "$#" -gt 4 ]; then
    printf '%s\n' "$usage" >&2
    exit 2
  fi
else
  if [ "$#" -ne 2 ] || [ "$rerun" -eq 1 ] || [ "$mode" != default ]; then
    printf '%s\n' "$usage" >&2
    exit 2
  fi
fi

name=$1
case "$name" in
  '' | [!a-zA-Z0-9]* | *[!a-zA-Z0-9_-]*) fail 'Invalid lane name: use letters, digits, underscores or hyphens; start with a letter or digit.' ;;
esac

common=$(git rev-parse --path-format=absolute --git-common-dir) || fail 'Run inside the repository.'
primary=$(dirname "$common")
mkdir -p "$primary/.local"
local_dir=$(cd "$primary/.local" && pwd -P)
notes=${AGI_LANE_NOTES_DIR:-$local_dir/agent-lanes}
mkdir -p "$notes"
notes=$(cd "$notes" && pwd -P)
reports=$notes/reports
pids=$notes/pids
inbox=$notes/inbox

if [ "$reply" -eq 0 ]; then
  preset=$2
  case " $presets " in
    *" $preset "*) ;;
    *) fail "Unknown preset: $preset. Presets: $presets" ;;
  esac
  if [ "$mode" != default ]; then
    case "$preset" in
      sol-* | astra-*) ;;
      *) [ "$mode" != workspace-write ] || fail "Restricted mode requires a Codex preset."
           fail "Read-only mode is supported for Codex presets (sol-*, astra-*) only; got $preset." ;;
    esac
  fi

  [ -f "$3" ] && [ -r "$3" ] || fail "Cannot read brief: $3"
  brief=$(cd "$(dirname "$3")" && pwd -P)/$(basename "$3")
  case "$brief" in
    "$local_dir"/*) ;;
    *) fail "Brief must be under $local_dir: $brief" ;;
  esac

  if [ "$#" -eq 4 ]; then
    worktree=$4
    [ -d "$worktree" ] || fail "Worktree directory missing: $worktree"
    worktree=$(cd "$worktree" && pwd -P)
  else
    lanes=${AGI_LANES_DIR:-$HOME/repos/agi-wt}
    [ -d "$lanes" ] || fail "Lanes directory missing: $lanes (pass the worktree explicitly to use the main checkout)"
    worktree=$(cd "$lanes" && pwd -P)/$name
    case "${AGI_LANE_REPO_DIR:-}" in
      "") ;;
      *[!a-zA-Z0-9_-]*) fail 'Invalid AGI_LANE_REPO_DIR.' ;;
      *) worktree=$worktree/$AGI_LANE_REPO_DIR ;;
    esac
    [ -d "$worktree" ] || fail "Worktree directory missing: $worktree"
    [ "$(git -C "$worktree" symbolic-ref --quiet --short HEAD || true)" = "lane/$name" ] || fail "Expected branch lane/$name in worktree: $worktree"
  fi
  message=
else
  message=$2
  preset=
  brief=
  worktree=
fi

mkdir -p "$reports" "$pids" "$inbox"
log=$reports/$name.log
pid_file=$pids/$name.pid
identity_file=$pids/$name.identity
exit_file=$pids/$name.exit
worktree_file=$pids/$name.worktree
preset_file=$pids/$name.preset
# Preserve the original metadata path and accept existing 0/1 sessions.
mode_file=$pids/$name.read-only
brief_file=$pids/$name.brief
session_file=$pids/$name.session

# A lane is live while its pid exists, it has no exit file and its recorded identity
# (start time and executable) still matches, so a reused pid does not count.
live() {
  pid=$(cat "$pids/$1.pid" 2> /dev/null || true)
  case "$pid" in '' | *[!0-9]*) return 1 ;; esac
  [ ! -e "$pids/$1.exit" ] || return 1
  kill -0 "$pid" 2> /dev/null || return 1
  if [ -s "$pids/$1.identity" ]; then
    now=$(LC_ALL=C ps -p "$pid" -o lstart= -o comm= 2> /dev/null || true)
    [ "$now" = "$(cat "$pids/$1.identity")" ] || return 1
  fi
  return 0
}

# mkdir claims the lane before any check/archive/write. A killed launcher may
# leave a claim: refuse it explicitly rather than risk reclaiming a new owner.
lock=$pids/$name.launch
if ! mkdir "$lock" 2> /dev/null; then
  owner=$(cat "$lock/owner" 2> /dev/null || true)
  if [ -n "$owner" ] && ! kill -0 "$owner" 2> /dev/null; then
    fail "Stale lane launch claim: $lock (verify no launcher is running, then remove this directory)."
  fi
  fail "Lane launch already claimed: $name ($lock)."
fi
release_claim() {
  rm -f "$lock/owner"
  rmdir "$lock"
}
trap release_claim 0
trap 'exit 1' HUP INT TERM
printf '%s\n' "$$" > "$lock/owner"

if [ "$reply" -eq 0 ] && [ -e "$log" ] && [ "$rerun" -ne 1 ]; then
  fail "Lane log already exists: $log (archive it or pass --rerun)."
fi
if live "$name"; then
  fail "Lane pid still exists; do not move its log: $(cat "$pid_file")"
fi

if [ "$reply" -eq 1 ]; then
  [ -s "$session_file" ] || fail "Lane $name has no session id recorded; cannot resume."
  session=$(cat "$session_file")
  [ -f "$preset_file" ] && [ -f "$worktree_file" ] || fail "Lane $name has no launch metadata; cannot resume."
  preset=$(cat "$preset_file")
  worktree=$(cat "$worktree_file")
  mode=$(cat "$mode_file" 2> /dev/null) || fail "Missing sandbox mode for $name."
  case "$mode" in
    0) mode=default ;;
    1) mode=read-only ;;
    default | read-only | workspace-write) ;;
    *) fail "Invalid sandbox mode for $name." ;;
  esac
  case "$mode:$preset" in
    default:* | *:sol-* | *:astra-*) ;;
    *) fail "Cannot resume a sandboxed lane with $preset." ;;
  esac
  case " $presets " in
    *" $preset "*) ;;
    *) fail "Lane $name has unknown preset: $preset" ;;
  esac
  [ -d "$worktree" ] || fail "Lane $name worktree directory missing: $worktree"
fi

if [ "$reply" -eq 0 ] && [ -e "$log" ]; then
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  [ ! -e "$reports/$name.$stamp.log" ] || fail 'Archive timestamp already exists; retry later.'
  mv "$log" "$reports/$name.$stamp.log"
  report=$reports/$name.md
  [ ! -e "$report" ] || mv "$report" "$reports/$name.$stamp.md"
  sent=$inbox/$name.sent.md
  [ ! -e "$sent" ] || mv "$sent" "$inbox/$name.$stamp.sent.md"
  for file in "$pid_file" "$identity_file" "$exit_file" "$worktree_file" "$preset_file" "$mode_file" "$brief_file" "$session_file"; do
    [ ! -e "$file" ] || mv "$file" "${file%.*}.$stamp.${file##*.}"
  done
fi

# `npm run` puts node_modules/.bin first on PATH, where a package may install its own agent
# CLI. The lane must run the operator's installed CLI, so those entries are dropped.
PATH=$(printf '%s\n' "$PATH" | tr ':' '\n' | grep -v '/node_modules/\.bin$' | paste -sd: -)
export PATH

if [ "$reply" -eq 1 ]; then
  prompt=$message
else
  prompt="Read and follow the brief at $brief exactly."
fi
if [ "$mode" = read-only ]; then
  prompt="$prompt
You are a read-only reviewer. Return your report as your reply; the runner saves it as the lane's report file."
elif [ "$mode" = workspace-write ]; then
  prompt="$prompt
Work inside the workspace sandbox. Never request elevation or bypass restrictions. If an operation is denied, continue independent work and name the blocked command and remaining checks in your final reply. Leave changes for the integrator to commit if Git is read-only. The runner saves your final reply as your report."
fi

case "$preset" in
  sol-* | astra-*)
    effort=${preset#*-}
    model=gpt-6.2-sol
    [ "${preset%%-*}" != astra ] || model=gpt-6.3-astra
    set -- codex exec
    if [ "$reply" -eq 1 ]; then
      set -- "$@" resume
    fi
    # Pin standard service tier (never priority/fast) and allow AGENTS.md past 32 KiB.
    set -- "$@" -m "$model" -c "model_reasoning_effort=\"$effort\"" \
      -c 'service_tier="default"' -c 'project_doc_max_bytes=65536'
    if [ "$mode" != default ]; then
      if [ "$reply" -eq 0 ]; then
        set -- "$@" --sandbox "$mode"
      else
        set -- "$@" -c "sandbox_mode=\"$mode\""
      fi
      set -- "$@" -c 'approval_policy="never"' --ignore-user-config --ignore-rules --json
    else
      set -- "$@" --dangerously-bypass-approvals-and-sandbox --json
    fi
    if [ "$reply" -eq 0 ]; then set -- "$@" -C "$worktree"; fi
    if [ "$reply" -eq 1 ]; then set -- "$@" "$session"; fi
    set -- "$@" "$prompt"
    ;;
  opus-* | fable-*)
    # Full ids: an update of the CLI must not change which model a preset starts.
    model=claude-opus-5-6
    [ "${preset%%-*}" != fable ] || model=claude-fable-5-2
    set -- claude --print "$prompt" --model "$model" --effort "${preset#*-}" \
      --output-format json --dangerously-skip-permissions --strict-mcp-config \
      --add-dir "$local_dir" --add-dir "$worktree"
    ;;
  carbon-* | neon-* | helium-* | agy-opus-* | agy-sonnet-high)
    case "$preset" in
      carbon-* | neon-*) model="gemini-4-$preset" ;;
      helium-*) model="gemini-$preset" ;;
      agy-opus-high) model=claude-opus-5-5-high ;;
      agy-opus-medium) model=claude-opus-5-5-medium ;;
      agy-opus-low) model=claude-opus-5-5-low ;;
      agy-sonnet-high) model=claude-sonnet-5-5-high ;;
    esac
    set -- agy -p "$prompt" --model "$model" \
      --dangerously-skip-permissions --output-format json \
      --add-dir "$local_dir" --add-dir "$worktree"
    ;;
  swe21-high | swe21-xhigh | swe21-max)
    # Devin runs only its included SWE-2.1 presets; Ultrafast (-lightning) variants bill API spend.
    model="swe-2-1-${preset#swe21-}"
    set -- devin -p "$prompt" --model "$model" --permission-mode dangerous \
      --respect-workspace-trust false
    ;;
  kimi-*)
    mkdir -p "$notes/sessions/$name"
    set -- omp -p --model kimi-code/k3.1-pro --thinking "${preset#*-}" --mode json \
      --session-dir "$notes/sessions/$name" --cwd "$worktree" --add-dir "$local_dir" "$prompt"
    ;;
esac

# Claude presets run on the operator's Claude login rather than an API key from the shell.
case "$preset" in
  opus-* | fable-*) unset ANTHROPIC_API_KEY ;;
esac

# Insert the CLI-specific resume selector while preserving preset flags.
if [ "$reply" -eq 1 ]; then
  case "$preset" in
    opus-* | fable-*)
      shift 3
      set -- claude --print "$prompt" --resume "$session" "$@"
      ;;
    carbon-* | neon-* | helium-* | agy-*)
      shift 3
      set -- agy -p "$prompt" --conversation "$session" "$@"
      ;;
    swe21-*)
      shift 3
      set -- devin -p "$prompt" --resume "$session" "$@"
      ;;
    kimi-*)
      shift 2
      set -- omp -p --resume "$session" "$@"
      ;;
  esac
else
  rm -f "$session_file"
  (set -C; : > "$log") || fail "Lane log already exists: $log"
  printf '%s\n' "$worktree" > "$worktree_file"
  printf '%s\n' "$preset" > "$preset_file"
  printf '%s\n' "$mode" > "$mode_file"
  printf '%s\n' "$brief" > "$brief_file"
fi

if [ "$reply" -eq 1 ]; then
  if [ ! -f "$exit_file" ]; then
    printf '\nrun interrupted\n' >> "$log"
  elif ! tail -n 1 "$log" | grep -Eq '^exit [0-9]+$'; then
    printf '\nexit %s\n' "$(cat "$exit_file")" >> "$log"
  fi
  round=$(awk '/^(exit [0-9]+|run interrupted)$/ {n++} END {print n + 1}' "$log")
  printf '## %s — Run %s\n\n%s\n\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$round" "$message" >> "$inbox/$name.sent.md"
fi

rm -f "$identity_file" "$exit_file"
# Read the log for the reply only after the agent has finished appending to it.
# shellcheck disable=SC2094
nohup sh -c '
  identity_file=$1
  exit_file=$2
  LC_ALL=C ps -p $$ -o lstart= -o comm= > "$identity_file"
  cd "$3" || exit 1
  session_script=$4
  preset=$5
  session_file=$6
  mode=$7
  reply_script=$8
  log_file=$9
  report_file=${10}
  shift 10
  interrupted=
  relay() {
    interrupted=$2
    [ -z "${child:-}" ] || kill -s "$1" "$child" 2> /dev/null || :
  }
  trap "relay TERM 143" TERM
  trap "relay INT 130" INT
  node "$session_script" "$preset" "$session_file" "$@" &
  child=$!
  wait "$child"
  status=$?
  if [ -n "$interrupted" ]; then
    wait "$child" 2> /dev/null || :
    status=$interrupted
  fi
  child=
  trap "" TERM INT
  [ "$mode" != default ] && node "$reply_script" "$log_file" "$report_file" "$preset"
  printf "\nexit %s\n" "$status"
  printf "%s\n" "$status" > "$exit_file.$$.tmp"
  mv "$exit_file.$$.tmp" "$exit_file"
  exit "$status"
' lane-agent "$identity_file" "$exit_file" "$worktree" "$script_dir/session.mjs" "$preset" "$session_file" "$mode" "$script_dir/reply.mjs" "$log" "$reports/$name.md" "$@" < /dev/null >> "$log" 2>&1 &
pid=$!
printf '%s\n' "$pid" > "$pid_file"
release_claim
trap - 0 HUP INT TERM
printf 'PID %s; log %s\n' "$pid" "$log"
if [ "$wait_for_exit" -eq 1 ]; then
  status=0
  wait "$pid" || status=$?
  exit "$status"
fi
