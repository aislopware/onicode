# Devices

Stream and interact with live iOS Simulators, Android Emulators, and physical Android devices right beside a thread, and let agents inspect and drive them via `device_*` tools and the `agent-device` CLI.

## Open a device

Open the right panel in a project thread and choose **Device** (first-time setup starts the device hub, checks iOS/Android tools, and asks whether agents may control devices).

- Start a stopped device or attach to a running one; open additional devices via **+ → Device**.
- Click, drag, and type directly on the live screen; use the toolbar for Home, Back, Recents, rotate, power off, **3D view** (and fold/unfold on foldables), **Tools**, or **Float device over chat**.
- **Tools drawer**: Inspect the foreground app, toggle dark mode, text size, accessibility overlays, mock location, app permissions, iOS VoiceOver / test push notifications, and Android orientation / network toggles.
- Closing a tab stops streaming without powering off the device. Turn off **Settings → Devices → Use devices** to stop helper processes.

## Host prerequisites

Devices run on the environment's server machine (or an SSH or Device Farm host):

- **iOS Simulators**: macOS with Xcode.
- **Android Emulators**: Android SDK Platform-Tools, Android Emulator, Command-line Tools (latest), an AVD created in Android Studio, and `ffmpeg` with `libx264` on `PATH` (or `SERVE_EMU_FFMPEG`). Set `ANDROID_HOME` for custom SDK paths.
- **Physical Android devices**: SDK Platform-Tools only (no `ffmpeg`). Enable **USB debugging** (and **USB debugging (Security settings)** on Xiaomi devices), or pair wirelessly via `adb pair <addr>:<pairing-port>` then `adb connect <addr>:<port>`.

Restart the environment server after installing SDK tools or changing `PATH` / `SERVE_EMU_FFMPEG`.

On macOS and Windows, Onicode requests the host GPU for smoother Android emulator graphics. If the emulator fails to start or shows a black screen, set `EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS="-gpu auto"` on the host to restore automatic selection. Restart the environment server (for SSH devices, turn device support off and on), then power off and restart any running emulator.

## Agents and devices

Enable **Settings → Devices → Agents can use devices** so agents can drive devices through `agent-device` (restart existing agent sessions after enabling). First iOS tap builds a small test runner once per server (~2 minutes).

When an agent opens a device, it floats over chat by default (disable **Settings → Browser → Auto-show floating preview** to open in the right panel instead). On mobile, tap the device button above the composer to watch and interact.

## Remote connections

Device video streams through the environment server (works over LAN and Tailscale). Live video requires HTTPS or `localhost`—plain HTTP remote origins fall back to still images on iOS and disable video on Android (except Expo Simulators).

## SSH device hosts

Use simulators/emulators on another macOS or Linux machine (e.g., a Mac build host from Linux/Windows):

1. Open **Settings → Devices → Add source → Machine over SSH** and enter an SSH alias or `user@host` (uses the environment server's SSH config/keys; no password prompts).
2. Run **Test connection** to verify SSH, Node.js 24+, npm, and SDK tools (Android on SSH hosts requires full SDK tools + `ffmpeg` for emulators).
3. First listing installs pinned device helpers on the SSH host.

> Note: Remote simulators cannot reach `localhost` dev servers (like Metro) on your main host without port forwarding or a reachable network address.

## Device Farm

[Device Farm](https://github.com/aislopware/devicefarm) pools physical Android and iOS devices,
virtual iPhones (`vphone`), iOS simulators, and Android emulators across machines behind a single
hub.

Turn on **Use devices** in **Settings → Devices**, then choose **Add source → Device Farm**.
If your server already has `farm` CLI hubs configured (`~/.config/farm/config.toml`, `FARM_HUB`,
or a local `~/.farm` daemon), Onicode detects them automatically for one-click setup.

- **Authentication:** Leave the bearer token blank when your server connects over Tailscale WhoIs
  or uses credentials from its `farm` CLI config. Add a bearer token for remote or
  token-authenticated hubs. Use HTTPS or a Tailscale tailnet whenever sending a
  bearer token, because the token is attached to hub requests.
- **Sticky leases & virtual device shutdown:** Sticky leases prefer re-leasing the same device
  between sessions. Turning on **Stop virtual devices on return** shuts down virtual simulators,
  emulators, and `vphone` instances when returned to the farm without deleting enrolled simulators.
  **iOS simulator boot** defaults to **Slim**, skipping heavy background Apple daemons for faster
  boot. Physical phones are shared across leases and are not automatically factory-reset on return.
- **Live updates & controls:** The Device panel receives live fleet updates from the hub over SSE,
  supports AVCC H.264 and MJPEG streaming, direct touch/keyboard/button input where supported, and
  native screenshots. Active leases renew up to the configured lease limit and then return to the
  farm; choose **Return device to farm** (or click the return button in the device list) when done.
- **Agent automation:** Devices whose farm agent exposes `agent-device` can be driven directly by
  agents through `device.*` without installing local CLI helpers. Devices without `agent-device`
  remain available to view, interact with, and screenshot in the Device panel.

## Device tool updates

The Onicode server manages device hub and `agent-device` versions automatically on itself and SSH hosts. Check versions in **Settings → Devices → Check versions**; update the remote Onicode server to receive newer device tools.
