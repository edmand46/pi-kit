#!/bin/sh
# The bottom chrome at a given terminal size, on a real pi with the user's settings: starts
# pi in a tmux pane, types "hello" so the editor row is visible, and prints the last rows.
# Nothing is sent to the model and no session is written.
#
# Usage: scripts/probe-bottom.sh [rows] [columns] [tail]   (defaults: 42 159 8)
# Needs tmux. The probe session is killed on exit.
set -u
ROWS="${1:-42}"
COLS="${2:-159}"
TAIL="${3:-8}"
SESSION="pikit-bottom-probe"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

if ! command -v tmux >/dev/null 2>&1; then
	echo "tmux is not installed" >&2
	exit 1
fi

tmux kill-session -t "$SESSION" 2>/dev/null
trap 'tmux kill-session -t "$SESSION" 2>/dev/null' EXIT
# The harness's PI_* variables would make the probe look like a child agent: drop them.
tmux new-session -d -s "$SESSION" -x "$COLS" -y "$ROWS" -c "$ROOT" \
	"env -u PI_CODING_AGENT -u PI_SESSION_ID -u PI_SESSION_FILE -u PI_MODEL -u PI_PROVIDER -u PI_REASONING_LEVEL pi --no-session"
sleep 6
tmux send-keys -t "$SESSION" -l "hello"
sleep 1.5
tmux capture-pane -p -t "$SESSION" | awk -v tail="$TAIL" '{ lines[NR] = $0 } END { for (i = NR - tail + 1; i <= NR; i++) printf "%2d|%s|\n", i - 1, lines[i] }'
