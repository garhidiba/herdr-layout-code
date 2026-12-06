#!/bin/sh
# Claude Code statusLine tap: saves rate_limits from the statusLine input for the
# Herdr status bar, then hands the same input to the original statusLine command.
dir="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
payload=$(cat)
case "$payload" in
  *'"rate_limits"'*)
    printf '%s' "$payload" | python3 -c '
import sys, json, os, time, tempfile
tmp = None
try:
    r = json.load(sys.stdin).get("rate_limits")
    if r:
        os.makedirs(sys.argv[1], exist_ok=True)
        p = os.path.join(sys.argv[1], "claude-usage.json")
        with tempfile.NamedTemporaryFile(dir=sys.argv[1], prefix=".claude-usage.", suffix=".tmp", mode="w", delete=False) as f:
            tmp = f.name
            json.dump({"at": int(time.time()), "rate_limits": r}, f)
        os.replace(tmp, p)
        tmp = None
except Exception:
    pass
finally:
    if tmp:
        try:
            os.unlink(tmp)
        except OSError:
            pass
' "$dir" 2>/dev/null || :
    ;;
esac
if [ -r "$dir/claude-statusline-orig.sh" ]; then
  printf '%s' "$payload" | sh -c "$(cat "$dir/claude-statusline-orig.sh")"
fi
