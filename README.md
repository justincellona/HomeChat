# Walkie

A push-to-talk walkie-talkie for two people on the same home Wi-Fi. It knows when either of you is in a meeting.

- **Meeting detection:** if your webcam is on (in any app: Meet, Zoom, Teams…), you show as **In a meeting**. The **Busy** switch also marks you as busy, for camera-off calls.
- **Talking:** hold the big button (or hold the space bar) and the other person hears you live. The button stays off while they're in a meeting. If they join a meeting partway through, your mic cuts out right away.
- **Menu bar / tray dot:** shows the other person's status. Green means free, red means in a meeting, a gray ring means offline. Closing the window keeps Walkie running there.
- **🔔 Tell me when they're free:** sends you a notification as soon as their meeting ends.

No accounts and no cloud. The two computers find each other on your home network and talk directly.

## Install

**Mac:** open `dist/Walkie-1.0.0-universal.dmg` and drag Walkie to Applications. Allow microphone access when it asks.

**Windows:** copy `dist/Walkie Setup 1.0.0.exe` to her PC and run it.
- SmartScreen will say "Windows protected your PC" because the app isn't signed. Click **More info → Run anyway**.
- When Windows Firewall asks, allow Walkie on **Private networks**. Without this the two computers can't see each other.
- (`dist/Walkie 1.0.0.exe` is a no-install portable version, if you'd rather use that.)

On first launch each of you enters your name. Walkie opens automatically at login after that.

## If you never see each other

1. Both computers must be on the same Wi-Fi network, with the same **Channel** in Settings (default `home`).
2. Some routers block the "I'm here" broadcast. Open Settings on one computer and type the other computer's address into **Partner's address**. Each computer shows its own address in Settings.

## Development

```bash
npm install
npm start                              # run from source
npm run build:mac-helper               # rebuild the macOS camera helper (native/camwatch.swift)
npm run dist:mac && npm run dist:win   # build installers into dist/
```

To test two copies on one machine: `WALKIE_PROFILE=b WALKIE_PORT=47812 npm start`.

How camera detection works:
- **macOS:** `native/camwatch` asks CoreMediaIO whether any camera is running.
- **Windows:** reads the registry entries behind Windows' "app is using your camera" privacy indicator.
