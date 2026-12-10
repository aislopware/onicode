# Onicode Mobile

> [!NOTE]
> The mobile app is not distributed publicly, and Expo Go is unsupported (native modules require the Expo Dev Client). See [Your own app](#your-own-app) to build and sign your own release.

Variants (`apps/mobile/app.config.ts`):

- `development`: Expo dev client, installable side-by-side as `Onicode Dev` (`appVersion` runtime policy)
- `production`: release build as `Onicode` (`fingerprint` runtime policy)

Run commands from `apps/mobile`. Put public configuration in the repo-root `.env` or `.env.local` (see [`../../.env.example`](../../.env.example)), not `apps/mobile/.env`.

## Development

Boot or connect a device, install the matching native client, then start Metro:

```bash
vp run mobile:install ios [simulator-udid]
# Or: vp run mobile:install android [emulator-or-phone-serial]
vp run dev:client
```

- `vp run mobile:install` resolves a fingerprint-matching client from the device, `~/.cache/onicode/native-clients/artifacts`, or the shared task cache before building (`--prepare` resolves before opening a device lease; `--session <name>` installs into an `agent-device` session). Create `~/.config/oni-task-cache/remote-only` or set `ONICODE_NATIVE_CLIENT_BUILD=remote` to forbid local builds on constrained machines.
- Use `vp run dev:client:reset` to clear Metro's transform cache once when stale transforms occur.
- Physical iPhones use `vp run ios:dev` (or `vp run ios:release` for a standalone Release build). After changing any native dependency patch, rerun CocoaPods before rebuilding an existing iOS project (pnpm assigns a new virtual-store path per patch hash).
- Personal Team builds omit widget/share extensions and Push/App Attest entitlements:

```bash
ONICODE_IOS_PERSONAL_TEAM=1 \
ONICODE_IOS_PERSONAL_TEAM_BUNDLE_ID=com.example.onicode.dev \
vp run ios:dev
```

- Inspect resolved Expo config with `vp run config:dev`, and run native static checks (`swiftlint`, `ktlint`, `detekt`) from the repo root with `vp run lint:mobile`.

## Your own app

Give your own build its identity in repo-root `.env`:

```dotenv
ONICODE_MOBILE_APP_ID=com.example.onicode
ONICODE_APPLE_TEAM_ID=ABCDE12345
```

With `ONICODE_MOBILE_APP_ID` set, the `production` variant inherits none of the maintainers' signing, update feeds (`ONICODE_MOBILE_UPDATES_URL`), or store-update feeds (`ONICODE_MOBILE_FEEDS_URL`, `ONICODE_MOBILE_IOS_STORE_URL`), while `development` keeps `Onicode Dev` so cached dev clients match. Build with `vp run ios:release` or `vp run android:prod`.

To enable push notifications for your own signed build:

1. For Android, set `ONICODE_ANDROID_GOOGLE_SERVICES_FILE` in repo-root `.env` first so the gateway deploys with Android bindings enabled (or redeploy after setting it).
2. Deploy [`infra/push-gateway`](../../infra/push-gateway) following [Push gateway](../../docs/operations/push-gateway.md) (it reads the same `.env`).
3. Set `ONICODE_PUSH_GATEWAY_URL`, enable Push Notifications + App Attest on your iOS App ID, and rebuild.
4. Set `ONICODE_PUSH_GATEWAY_URLS` to the same origin on each Onicode server/desktop build.
