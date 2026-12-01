# Brand icons

The brand is pixel art, and its source is code:

- `packages/shared/src/oniMark.ts`: the oni and the wordmark.
- `packages/shared/src/oniSplashScene.ts`: the splash landscape, which the desktop app draws live.
- `scripts/lib/pixel-brand.ts`: the app icon, with simplified 64, 32, 24, and 16 px versions.

`vp run icons:export` draws every tracked image from those: the desktop, iOS, and Android icons, the
Windows ICO, the layers of the two Icon Composer projects, the mobile splash image and its scene
layers, and the widget mark. `vp run icons:check` fails when a tracked image no longer matches the
code. The output depends on nothing but the code, so it is the same on every machine.

Do not edit a generated image. Change the art and export again.

## Scaling

Every size is a whole multiple of a drawn grid, scaled nearest-neighbour, so each pixel stays a
square. The one exception is the 48 px ICO entry, which has no whole step from a drawn size and is
resampled. Draw a new small size by hand rather than shrinking a larger one: below 64 px the
landscape turns to noise.

## Icon Composer projects

`dev/app-icon.icon` and `prod/app-icon.icon` hold two flat layers, the oni over the landscape, with
glass, specular, and shadow off: Liquid Glass smears pixel art. The iOS app and the packaged macOS
app ship the project itself (macOS through electron-builder, which needs Xcode 26's `actool`), and
the OS adds the shape. `*-macos-1024.png` is the classic macOS icon, an 824 px body inset 100 px
over a soft shadow, for the dev app's Dock icon and the permission helper.

Dev and production share one drawing.
