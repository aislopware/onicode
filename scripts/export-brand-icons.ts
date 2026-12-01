#!/usr/bin/env node

// Draws every tracked brand image from the pixel art in `lib/pixel-brand.ts` and the shared mark
// and splash scene. The output is a pure function of that code, so `--check` can compare bytes.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ONI_MARK_HEIGHT, ONI_MARK_PATHS, ONI_MARK_WIDTH } from "@onicode/shared/oniMark";
import {
  createOniSplashScene,
  oniSplashSettled,
  type OniSplashLayer,
} from "@onicode/shared/oniSplashScene";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import sharp from "sharp";

import { BRAND_ASSET_PATHS, MOBILE_SPLASH_LAYER_PATHS } from "./lib/brand-assets.ts";
import { encodePngIco, WINDOWS_ICON_SIZES } from "./lib/icon-export.ts";
import {
  icon16,
  icon24,
  icon32,
  icon64,
  ICON_GRID,
  iconOniPixel,
  iconPixel,
  iconScenePixel,
  markRaster,
  raster,
  rasterBytes,
  roundCorners,
  scaleRaster,
  type Raster,
} from "./lib/pixel-brand.ts";

export class BrandAssetRenderError extends Schema.TaggedError<BrandAssetRenderError>()(
  "BrandAssetRenderError",
  { cause: Schema.Defect() },
) {}

export class BrandAssetsStaleError extends Schema.TaggedError<BrandAssetsStaleError>()(
  "BrandAssetsStaleError",
  { paths: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `Generated brand assets are stale: ${this.paths.join(", ")}. Run \`vp run icons:export\`.`;
  }
}

const png = (source: Raster) =>
  sharp(rasterBytes(source), {
    raw: { width: source.width, height: source.height, channels: 4 },
  })
    .png({ compressionLevel: 9 })
    .toBuffer();

// The classic macOS icon: an 824-px body inset 100 px in a 1024 canvas, over a soft shadow. It is
// the dev app's Dock icon and the permission helper's picture; the packaged app compiles the Icon
// Composer project instead.
const MAC = { canvas: 1024, body: 824, radius: 185, shadowDrop: 10, shadowBlur: 12 } as const;
const macShape = (fill: string, drop: number) =>
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${MAC.canvas}" height="${MAC.canvas}"><rect x="100" y="${100 + drop}" width="${MAC.body}" height="${MAC.body}" rx="${MAC.radius}" fill="${fill}"/></svg>`,
  );
async function macIcon(tile: Buffer) {
  const body = await sharp(tile).resize(MAC.body, MAC.body, { kernel: "nearest" }).toBuffer();
  const masked = await sharp({
    create: { width: MAC.canvas, height: MAC.canvas, channels: 4, background: "#00000000" },
  })
    .composite([
      { input: body, left: 100, top: 100 },
      { input: macShape("#fff", 0), blend: "dest-in" },
    ])
    .png()
    .toBuffer();
  const shadow = await sharp(macShape("rgba(0,0,0,0.35)", MAC.shadowDrop))
    .blur(MAC.shadowBlur)
    .png()
    .toBuffer();
  return sharp(shadow)
    .composite([{ input: masked }])
    .png({ compressionLevel: 9 })
    .toBuffer();
}

// A size with no whole-number step from a drawn one (48) is resampled from the next one up.
async function windowsIco(drawn: ReadonlyMap<number, Raster>) {
  const renditions = [];
  for (const size of WINDOWS_ICON_SIZES) {
    const source = [16, 24, 32, 64, 128].find(
      (candidate) => candidate >= size || candidate === 128,
    )!;
    const base = drawn.get(source)!;
    const contents =
      size % source === 0
        ? await png(scaleRaster(base, size / source))
        : await sharp(await png(scaleRaster(base, 4)))
            .resize(size, size, { kernel: "lanczos3" })
            .png({ compressionLevel: 9 })
            .toBuffer();
    renditions.push({ size, contents });
  }
  return encodePngIco(renditions);
}

// Android shows the central 72 of an adaptive layer's 108 dp. The icon's 128-px tile is that part,
// so a layer is 192 px of the same grid: the tile plus 32 px of bleed on every side.
const ADAPTIVE = { grid: 192, bleed: 32, scale: 3 } as const;
const adaptiveLayer = (pixel: (x: number, y: number) => number) =>
  scaleRaster(
    raster(ADAPTIVE.grid, ADAPTIVE.grid, (x, y) => pixel(x - ADAPTIVE.bleed, y - ADAPTIVE.bleed)),
    ADAPTIVE.scale,
  );

// The mobile splash scene, laid out for a 120 × 260 phone frame and drawn far past it so a tablet
// in either orientation still sees landscape. The frame's centre, where the oni stands, is the
// centre of the layer.
const SPLASH_FRAME = { width: 120, height: 260, unit: 2 } as const;
const SPLASH_WORLD = 480;
const SPLASH_LAYERS: ReadonlyArray<OniSplashLayer> = ["sky", "back", "mid", "front"];
function splashLayers() {
  const left = Math.round((SPLASH_FRAME.width - SPLASH_WORLD) / 2);
  const top = Math.round((SPLASH_FRAME.height - SPLASH_WORLD) / 2);
  const scene = createOniSplashScene({
    ...SPLASH_FRAME,
    extent: { left, right: left + SPLASH_WORLD, bottom: top + SPLASH_WORLD },
  });
  const settled = oniSplashSettled();
  return SPLASH_LAYERS.map(
    (name) =>
      [
        name,
        raster(SPLASH_WORLD, SPLASH_WORLD, (x, y) => scene.layer(name, x + left, y + top, settled)),
      ] as const,
  );
}

const markSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${ONI_MARK_WIDTH} ${ONI_MARK_HEIGHT}"><path fill="#000000" d="${ONI_MARK_PATHS.body}"/></svg>\n`;

// Full bleed, so it renders as large as other apps' status bar icons.
const agentActivityMarkXml = `<!-- Generated by scripts/export-brand-icons.ts. -->
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="24dp" android:height="24dp"
    android:viewportWidth="${ONI_MARK_WIDTH}" android:viewportHeight="${ONI_MARK_WIDTH}">
    <group android:translateY="${(ONI_MARK_WIDTH - ONI_MARK_HEIGHT) / 2}">
        <path android:fillColor="#FFFFFFFF" android:pathData="${ONI_MARK_PATHS.body}" />
    </group>
</vector>
`;

async function renderBrandAssets() {
  const tile = raster(ICON_GRID, ICON_GRID, iconPixel);
  const full = await png(scaleRaster(tile, 8));
  const rounded = new Map([
    [16, roundCorners(icon16(), 3)],
    [24, roundCorners(icon24(), 5)],
    [32, roundCorners(icon32(), 7)],
    [64, roundCorners(icon64(), 14)],
    [128, roundCorners(tile, 28)],
  ]);
  const universal = await png(scaleRaster(rounded.get(128)!, 8));
  const mac = await macIcon(full);
  const ico = await windowsIco(rounded);
  const flatTile = await png(scaleRaster(tile, 2));
  const sceneLayer = await png(scaleRaster(raster(ICON_GRID, ICON_GRID, iconScenePixel), 8));
  const oniLayer = await png(scaleRaster(raster(ICON_GRID, ICON_GRID, iconOniPixel), 8));
  const P = BRAND_ASSET_PATHS;

  const outputs = new Map<string, Buffer>([
    [P.developmentIosIconPng, full],
    [P.productionIosIconPng, full],
    [P.developmentUniversalIconPng, universal],
    [P.productionLinuxIconPng, universal],
    [P.developmentDesktopIconPng, mac],
    [P.productionMacIconPng, mac],
    [P.developmentWindowsIconIco, ico],
    [P.productionWindowsIconIco, ico],
    [P.developmentIconTilePng, flatTile],
    [P.productionIconTilePng, flatTile],
    [P.androidAdaptiveBackgroundPng, await png(adaptiveLayer(iconScenePixel))],
    [P.androidAdaptiveForegroundPng, await png(adaptiveLayer(iconOniPixel))],
    // Themed icons and the status bar tint a silhouette, so the eyes are holes.
    [P.androidMonochromeIconPng, await png(markRaster(432, 12, "hole"))],
    [P.androidNotificationIconPng, await png(markRaster(96, 5, "hole"))],
    // 96 of the splash image's 288 dp: the size the in-app splash draws the oni at.
    [P.mobileSplashIconPng, await png(markRaster(1152, 24, "ink"))],
    [P.widgetMarkSvg, Buffer.from(markSvg)],
    [P.androidAgentActivityMarkXml, Buffer.from(agentActivityMarkXml)],
  ]);
  for (const project of [P.developmentIconComposerProject, P.productionIconComposerProject]) {
    outputs.set(`${project}/Assets/scene.png`, sceneLayer);
    outputs.set(`${project}/Assets/oni.png`, oniLayer);
  }
  for (const [name, layer] of splashLayers()) {
    const contents = await png(layer);
    for (const file of MOBILE_SPLASH_LAYER_PATHS(name)) outputs.set(file, contents);
  }
  return outputs;
}

export const exportBrandIcons = Effect.fn("exportBrandIcons")(function* (checkOnly: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repositoryRoot = path.resolve(import.meta.dirname, "..");
  const outputs = yield* Effect.tryPromise({
    try: renderBrandAssets,
    catch: (cause) => new BrandAssetRenderError({ cause }),
  });

  if (checkOnly) {
    const stale: string[] = [];
    for (const [file, contents] of outputs) {
      const current = yield* fs.readFile(path.join(repositoryRoot, file)).pipe(Effect.option);
      if (current._tag === "None" || !Buffer.from(current.value).equals(contents)) stale.push(file);
    }
    if (stale.length > 0) return yield* new BrandAssetsStaleError({ paths: stale });
    yield* Console.log(`All ${outputs.size} generated brand assets are current.`);
    return;
  }

  for (const [file, contents] of outputs) {
    const target = path.join(repositoryRoot, file);
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* fs.writeFile(target, contents);
  }
  yield* Console.log(`Wrote ${outputs.size} brand assets.`);
});

export const exportBrandIconsCommand = Command.make(
  "export-brand-icons",
  {
    check: Flag.Boolean("check").pipe(
      Flag.withDescription("Verify generated brand assets without modifying files."),
      Flag.withDefault(false),
    ),
  },
  ({ check }) => exportBrandIcons(check),
).pipe(Command.withDescription("Draw the brand's icons, splash layers, and marks from pixel art."));

if (import.meta.main) {
  Command.run(exportBrandIconsCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
