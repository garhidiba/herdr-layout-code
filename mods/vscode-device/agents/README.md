# Showing devices from an agent

The Devices column opens by itself when a device appears on the active space's machine (Settings › Devices › Auto Open). Agents can also ask for it, which helps when the device appears on another machine, when the column was closed, or to open a mirror.

## `herdr-device`

`mods/vscode-device/bin/herdr-device` is one POSIX `sh` script with no dependencies:

```sh
herdr-device open [serial]     # show the Devices column (and that device's row)
herdr-device mirror <serial>   # open an Android device's screen in scrcpy on the computer running Herdr
```

It writes the request to `~/.local/share/herdr-vscode/device-requests/` on the machine it runs on, and the column reads that folder on its next scan of that machine (about 3 s for the active space's machine, 15 s for the others). On the computer running Herdr, a plain `open` goes straight through `herdr-app do vscode-device.open`. To use it on another machine, copy the file there (for example to `~/.local/bin/herdr-device`).

## A rule for AGENTS.md / CLAUDE.md

Paste [AGENTS.snippet.md](AGENTS.snippet.md) into the project's `AGENTS.md` or `CLAUDE.md`. It tells the agent to run `herdr-device open` after it starts an emulator or runs an app on a device.

## A Claude Code hook

[post-tool-use.sh](post-tool-use.sh) runs `herdr-device open` after a Bash command that contains `emulator`, `simctl boot`, `flutter run`, `gradlew … install`, `adb install`, `expo run` or `react-native run-`. It stays silent otherwise and never fails the tool call. To use it, add this to your own Claude Code settings (`~/.claude/settings.json`, or a project's `.claude/settings.json`). Nothing here edits those files for you.

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          { "type": "command", "command": "sh ~/.config/herdr-app/mods/vscode-device/agents/post-tool-use.sh" }
        ]
      }
    ]
  }
}
```

On another machine, copy `post-tool-use.sh` and `bin/herdr-device` there and point `command` at your copy. The hook finds `herdr-device` on PATH first, else at `../bin/herdr-device` next to itself.
