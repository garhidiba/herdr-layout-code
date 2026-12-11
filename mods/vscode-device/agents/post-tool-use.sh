#!/bin/sh
# A Claude Code PostToolUse hook (see README.md here): after a Bash command that starts an emulator or simulator or runs
# an app on a device, ask Herdr's Devices column to show itself (herdr-device open). Anything else, or any failure,
# exits 0 without a word, so the agent never sees this hook.
input=$(cat)
if command -v node >/dev/null 2>&1; then
  cmd=$(printf '%s' "$input" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).tool_input?.command??""))}catch{}})' 2>/dev/null)
else
  cmd=$input
fi
printf '%s' "$cmd" | grep -Eq '(^|[^[:alnum:]_-])emulator( |$)|simctl +boot|flutter +run|gradlew[^|;&]* +(:[^ ]*:)?install|adb( +-s +[^ ]+)? +install|expo +run|react-native +run-' || exit 0
device=$(command -v herdr-device 2>/dev/null) || device="$(cd "$(dirname "$0")" && pwd)/../bin/herdr-device"
sh "$device" open >/dev/null 2>&1
exit 0
