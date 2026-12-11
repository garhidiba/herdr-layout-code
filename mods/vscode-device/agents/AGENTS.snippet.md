## Devices (Herdr)

- After you start an Android emulator, boot an iOS simulator, or install or run an app on a device (`emulator -avd`, `xcrun simctl boot`, `flutter run`, `./gradlew install…`, `adb install`, `npx expo run:…`, `react-native run-…`), run `herdr-device open [serial]` so the person sees the device in Herdr's Devices column.
- To show an Android device's screen, run `herdr-device mirror <serial>` (`adb devices` lists serials). Herdr opens scrcpy on the person's computer, through an ssh tunnel when the device is on another machine. Don't start scrcpy yourself.
- On the computer running Herdr, `herdr-app do vscode-device.open` also shows the column.
- If `herdr-device` isn't on PATH, it is `~/.config/herdr-app/mods/vscode-device/bin/herdr-device` on the computer running Herdr; on another machine, copy that one file there (for example to `~/.local/bin/`).
