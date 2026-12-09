<p align="center"><img src="build/icon-mac.png" width="128" alt="HomeChat icon"></p>

# HomeChat

A push-to-talk walkie-talkie for two people on the same home Wi-Fi. It knows when either of you is in a meeting.

<table>
  <tr>
    <td align="center"><img src="docs/screenshots/free.png" width="180" alt="Partner is free: hold to talk"><br><sub>Partner is free: hold to talk</sub></td>
    <td align="center"><img src="docs/screenshots/in-a-meeting.png" width="180" alt="Partner is in a meeting: leave a message"><br><sub>In a meeting: leave a message</sub></td>
    <td align="center"><img src="docs/screenshots/recording.png" width="180" alt="Recording a voice message"><br><sub>Recording a message</sub></td>
    <td align="center"><img src="docs/screenshots/voice-messages.png" width="180" alt="Voice messages waiting after a meeting"><br><sub>Messages waiting after a meeting</sub></td>
  </tr>
</table>

- **Meeting detection:** if your webcam is on (in any app: Meet, Zoom, Teams…), you show as **In a meeting**. The **Busy** switch also marks you as busy, for camera-off calls.
- **Talking:** hold the big button (or hold the space bar) and the other person hears you live. The button stays off while they're in a meeting. If they join a meeting partway through, your mic cuts out right away.
- **Microphone:** HomeChat uses your system's default mic. To use another one, pick it in Settings → Advanced, where **Hold to test** records a few words and plays them back when you let go.
- **Talk from any app:** hold **Right Option ⌥** (Mac) or **Right Ctrl** (Windows) anywhere, even with HomeChat in the background. You can change the key in Settings → Advanced. On a Mac, allow HomeChat under System Settings → Privacy & Security → **Accessibility** the first time (macOS may ask again after an update).
- **Mini window:** whenever the HomeChat window isn't in front (minimized, closed to the tray, or behind other apps), a small pill floats over your other windows with the other person's status, a hold-to-talk button and a count of new voice messages. Drag it anywhere; click the picture on its left to open HomeChat. Turn it off in Settings or the tray menu.
- **Menu bar / tray dot:** shows the other person's status. Green means free, red means in a meeting, a gray ring means offline. Closing the window keeps HomeChat running there.
- **Voice messages:** when the other person is in a meeting (or their computer is off), the button turns blue: **Hold to leave a message**, for up to 2 minutes. The message stays on your computer until theirs confirms it arrived, so nothing gets lost. They get a quiet badge during the meeting, then a notification when it ends. Messages wait in their window until they play them.
- **🔔 Bell:** when they're in a meeting, tap the bell next to their name and you'll get a notification as soon as their meeting ends.

No accounts and no cloud. The two computers find each other on your home network and talk directly.

## Install

**Mac:** open `HomeChat-1.3.16-universal.dmg` from the [latest release](https://github.com/justincellona/HomeChat/releases/latest) and drag HomeChat to Applications. Allow microphone access when it asks.

**Windows:** download `HomeChat-Setup-1.3.16.exe` from the [latest release](https://github.com/justincellona/HomeChat/releases/latest) and run it.
- SmartScreen will say "Windows protected your PC" because the app isn't signed. Click **More info → Run anyway**.
- When Windows Firewall asks, allow HomeChat on **Private networks**. Without this the two computers can't see each other.
- (`HomeChat-1.3.16-portable.exe` is a no-install portable version, if you'd rather use that.)

On first launch each of you enters your name. HomeChat opens automatically at login after that.

## Updates

HomeChat checks for a new version when it starts and every few hours. You can also check from the tray menu or at the bottom of Settings.
- **Windows** (installed version) **and Mac** (in Applications): the update downloads by itself. Click **Restart to update** in Settings when it's ready (a blue dot on the gear means one is waiting). On Windows it also installs the next time HomeChat quits.
- **Windows portable version**: click **Download**, then replace the old file.
- On a Mac, HomeChat only installs updates signed with the same certificate as the running copy.

## If you never see each other

1. Both computers must be on the same Wi-Fi network, with the same **Channel** in Settings → Advanced (default `home`).
2. Some routers block the "I'm here" broadcast. Open Settings → Advanced on one computer and type the other computer's address into **Partner's address**. Each computer shows its own address in Settings.

## Development

```bash
npm install
npm start                              # run from source
npm run build:mac-helper               # rebuild the macOS camera helper (native/camwatch.swift)
npm run dist:mac && npm run dist:win   # build installers into dist/
npm run release -- x.y.z "- What changed"   # bump, build, commit, push and publish a GitHub release
```

Mac builds are signed with a self-made "HomeChat Code Signing" certificate from the login keychain when it's there (see `scripts/sign-mac.js`), so macOS keeps HomeChat's permissions across updates. Without it, builds are ad-hoc signed.

Releases must include `latest.yml` and the `.blockmap`; the Windows updater reads them. `npm run release` uploads them.

To test two copies on one machine: `HOMECHAT_PROFILE=b HOMECHAT_PORT=47812 npm start`.

How camera detection works:
- **macOS:** `native/camwatch` asks CoreMediaIO whether any camera is running.
- **Windows:** reads the registry entries behind Windows' "app is using your camera" privacy indicator. That only catches calls with the camera on (and some work PCs never record Teams there), so the meeting windows of Teams and Zoom also count as busy, camera or not: Teams' separate meeting/call window (any Teams window not named after a page like Chat or Calendar) and Zoom's "Zoom Meeting" window.
