#!/usr/bin/env bash
# fake-claude-bridge.sh: stands in for journal-app/bin/bp-claude-bridge in the chat tests (MAM_CLAUDE_BRIDGE).
# Persistent mode (BP_CHAT_STREAM=1): reads stream-json user lines on stdin; per line emits 3 stream_event text deltas and
# a `result`. One-shot mode (no BP_CHAT_STREAM): reads the JSON payload, prints one JSON result (compaction).
# Env: FAKE_BRIDGE_MODE = normal | dead (first result of the run is "No conversation found") | hang (never answers) |
#      deadforever (every result is "No conversation found") | autherr (is_error "Invalid API key") | empty (one-shot: empty result) | exit (dies on the first message, stderr reason);
#      tools (a WebSearch tool_use line, then the normal reply: a busy turn);
#      FAKE_BRIDGE_MARKER = file to append the spawn env to (default /tmp/fake-claude-bridge.marker);
#      FAKE_BRIDGE_DELAY = seconds between deltas (default 0.02);
#      FAKE_BRIDGE_FAIL_DELAY = seconds before the exit / autherr failure of a turn (default 0: at once), so a test can queue questions behind it.
MODE="${FAKE_BRIDGE_MODE:-normal}"
MARK="${FAKE_BRIDGE_MARKER:-/tmp/fake-claude-bridge.marker}"
DELAY="${FAKE_BRIDGE_DELAY:-0.02}"
FAIL_DELAY="${FAKE_BRIDGE_FAIL_DELAY:-0}"
SID="${BP_CHAT_SESSION:-$(cat /proc/sys/kernel/random/uuid)}"
USAGE='{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":2,"cache_creation_input_tokens":1}'

{
	echo "SPAWN stream=${BP_CHAT_STREAM:-0}"
	for k in BP_CHAT_UID BP_CHAT_TODO_ID BP_CHAT_MODEL BP_CHAT_SESSION BP_CHAT_ROOT BP_CHAT_MAX_USD BP_MCP_SERVER BP_CHAT_API BP_CHAT_TOKEN BP_ANTHROPIC_KEY_FILE ANTHROPIC_API_KEY; do
		echo "$k=${!k-}"
	done
	echo "LEAK_SEAL=${MAM_SEAL_KEY:+yes}"
} >> "$MARK"

if [ "${BP_CHAT_STREAM:-}" != "1" ]; then
	PAYLOAD="$(cat)"
	printf '%s' "$PAYLOAD" > "$MARK.payload"
	case "$MODE" in
		autherr) printf '{"type":"result","is_error":true,"result":"Invalid API key","usage":%s,"total_cost_usd":0.001}\n' "$USAGE" ;;
		empty)   printf '{"type":"result","is_error":false,"result":"","session_id":"%s","usage":%s,"total_cost_usd":0.002}\n' "$SID" "$USAGE" ;;
		exit)    echo "fake bridge exploded" >&2; exit 3 ;;
		garbage) echo "not json" ;;
		array)   printf '[{"type":"system"},{"type":"result","is_error":false,"result":"SUMMARY array","session_id":"%s","usage":%s,"total_cost_usd":0.002}]\n' "$SID" "$USAGE" ;;
		*)       printf '{"type":"result","is_error":false,"result":"SUMMARY: the earlier chat in brief","session_id":"%s","usage":%s,"total_cost_usd":0.002}\n' "$SID" "$USAGE" ;;
	esac
	exit 0
fi

echo "fake bridge ready (this line is not JSON)"
printf '{"type":"system","subtype":"init","session_id":"%s","model":"fake","mcp_servers":[{"name":"bp_journal","status":"connected"}]}\n' "$SID"
delta() { printf '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"%s"}}}\n' "$1"; }
result() { printf '{"type":"result","subtype":"success","is_error":%s,"result":"%s","session_id":"%s","usage":%s,"total_cost_usd":0.01}\n' "$1" "$2" "$SID" "$USAGE"; }

while IFS= read -r line; do
	case "$MODE" in
		hang) exec sleep 3600 ;;
		exit) sleep "$FAIL_DELAY"; echo "fake bridge exploded" >&2; exit 4 ;;
		autherr) sleep "$FAIL_DELAY"; result true "Invalid API key" ; continue ;;
		deadforever) result true "No conversation found with session ID: $SID"; continue ;;
		dead)
			if [ ! -e "$MARK.dead" ]; then : > "$MARK.dead"; result true "No conversation found with session ID: $SID"; continue; fi ;;
	esac
	if [ "$MODE" = tools ]; then printf '{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"WebSearch","input":{}}]}}\n'; sleep "$DELAY"; fi
	delta "Hel"; sleep "$DELAY"; delta "lo "; sleep "$DELAY"; delta "there"; sleep "$DELAY"
	result false "Hello there"
done
