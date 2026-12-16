import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import React, { act, type ComponentType, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

interface FakeImageRef {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly release: ReturnType<typeof vi.fn>;
}

interface ImageItemProps {
  readonly imageSrc: { readonly uri: string };
  readonly onZoom: (isZoomed: boolean) => void;
  readonly onRequestClose: () => void;
  readonly onLongPress: (image: { readonly uri: string }) => void;
  readonly delayLongPress: number;
}

const requireCjs = NodeModule.createRequire(import.meta.url);
const babel: {
  transformSync: (
    code: string,
    options: Record<string, unknown>,
  ) => { readonly code?: string | null } | null;
} = requireCjs("@babel/core");
const expoPreset = requireCjs.resolve("babel-preset-expo");

const dimensionsByUri = new Map<
  string,
  { readonly width: number; readonly height: number } | null
>();
const loadAsync = vi.fn<(source: { readonly uri: string }) => Promise<FakeImageRef>>();

function loadPatchedImageItem(): ComponentType<ImageItemProps> {
  const imageItemPath = requireCjs.resolve(
    "react-native-image-viewing/dist/components/ImageItem/ImageItem.android.js",
  );
  const transformed = babel.transformSync(NodeFS.readFileSync(imageItemPath, "utf8"), {
    filename: imageItemPath,
    babelrc: false,
    configFile: false,
    presets: [[expoPreset, { enableBabelRuntime: false, jsxRuntime: "classic" }]],
    caller: { name: "metro", platform: "android", supportsStaticESM: false },
  });
  if (!transformed?.code) {
    throw new Error("Failed to transform ImageItem.android.js");
  }

  class FakeAnimatedValue {
    readonly value: number;
    constructor(value: number) {
      this.value = value;
    }
    interpolate() {
      return 1;
    }
    setValue() {}
  }

  class FakeAnimatedValueXY {
    readonly value: { readonly x: number; readonly y: number };
    constructor(value: { readonly x: number; readonly y: number }) {
      this.value = value;
    }
    getTranslateTransform() {
      return [{ translateX: this.value.x }, { translateY: this.value.y }];
    }
  }

  const ExpoImage = Object.assign(
    (props: {
      readonly source?: FakeImageRef;
      readonly style?: { readonly width?: number; readonly height?: number };
    }) => (
      <div
        data-expo-image={props.source?.id ?? ""}
        data-width={String(props.style?.width ?? "")}
        data-height={String(props.style?.height ?? "")}
      />
    ),
    { loadAsync },
  );

  const mockModules: Record<string, unknown> = {
    react: Object.assign(React, { default: React }),
    "react/jsx-runtime": requireCjs("react/jsx-runtime"),
    "react-native": {
      Animated: {
        Value: FakeAnimatedValue,
        ValueXY: FakeAnimatedValueXY,
        createAnimatedComponent: <T,>(Component: T) => Component,
        Image: (props: {
          readonly source?: { readonly uri?: string };
          readonly resizeMethod?: string;
        }) => (
          <div
            data-rn-image={props.source?.uri ?? ""}
            data-resize-method={props.resizeMethod ?? ""}
          />
        ),
      },
      ScrollView: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
      View: (props: { readonly children?: ReactNode; readonly pointerEvents?: string }) => (
        <div data-pointer-events={props.pointerEvents}>{props.children}</div>
      ),
      Dimensions: {
        get: () => ({ width: 400, height: 800 }),
      },
    },
    "expo-image": { Image: ExpoImage },
    "../../hooks/useImageDimensions": {
      __esModule: true,
      default: (src: { readonly uri?: string }) =>
        src?.uri ? (dimensionsByUri.get(src.uri) ?? null) : null,
    },
    "../../hooks/usePanResponder": {
      __esModule: true,
      default: ({
        initialScale,
        initialTranslate,
      }: {
        readonly initialScale: number;
        readonly initialTranslate: { readonly x: number; readonly y: number };
      }) => [{}, new FakeAnimatedValue(initialScale), new FakeAnimatedValueXY(initialTranslate)],
    },
    "../../utils": {
      getImageTransform: (
        image: { readonly width: number; readonly height: number } | null,
        screen: { readonly width: number; readonly height: number },
      ) => {
        if (!image?.width || !image?.height) return [];
        const scale = Math.min(screen.width / image.width, screen.height / image.height);
        return [
          { x: (screen.width - image.width) / 2, y: (screen.height - image.height) / 2 },
          scale,
        ];
      },
      getImageStyles: (
        image: { readonly width: number; readonly height: number } | null,
        translate: FakeAnimatedValueXY,
        scale: FakeAnimatedValue,
      ) => {
        if (!image?.width || !image?.height) return { width: 0, height: 0 };
        return {
          width: image.width,
          height: image.height,
          transform: [...translate.getTranslateTransform(), { scale }],
        };
      },
    },
    "./ImageLoading": {
      ImageLoading: () => <div data-loading="true" />,
    },
  };

  const moduleExports: { exports: { default?: ComponentType<ImageItemProps> } } = { exports: {} };
  const evaluate = new Function("require", "module", "exports", transformed.code) as (
    req: (id: string) => unknown,
    mod: typeof moduleExports,
    exp: typeof moduleExports.exports,
  ) => void;
  evaluate(
    (id) => {
      if (!(id in mockModules)) {
        throw new Error(`Unexpected require in ImageItem.android.js: ${id}`);
      }
      return mockModules[id];
    },
    moduleExports,
    moduleExports.exports,
  );
  if (!moduleExports.exports.default) {
    throw new Error("ImageItem.android.js did not export default");
  }
  return moduleExports.exports.default;
}

const ImageItem = loadPatchedImageItem();
const roots: Root[] = [];

function mountItem(uri: string) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const baseProps = {
    onZoom: vi.fn(),
    onRequestClose: vi.fn(),
    onLongPress: vi.fn(),
    delayLongPress: 800,
  };
  act(() => root.render(<ImageItem {...baseProps} imageSrc={{ uri }} />));
  return {
    container,
    rerender: (nextUri: string) =>
      act(() => root.render(<ImageItem {...baseProps} imageSrc={{ uri: nextUri }} />)),
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
  dimensionsByUri.clear();
  loadAsync.mockReset();
});

describe("react-native-image-viewing Android SVG fallback patch", () => {
  it("clears and releases stale fallback state when a recycled cell switches URIs", async () => {
    dimensionsByUri.set("file:///a.svg", { width: 0, height: 0 });
    dimensionsByUri.set("file:///b.svg", { width: 0, height: 0 });
    dimensionsByUri.set("file:///photo.png", null);

    const loadA = Promise.withResolvers<FakeImageRef>();
    const loadB = Promise.withResolvers<FakeImageRef>();
    loadAsync.mockImplementation(({ uri }) =>
      uri === "file:///a.svg" ? loadA.promise : loadB.promise,
    );

    const { container, rerender } = mountItem("file:///a.svg");
    const imgA: FakeImageRef = { id: "img-a", width: 100, height: 50, release: vi.fn() };
    await act(async () => {
      loadA.resolve(imgA);
      await Promise.resolve();
    });

    const renderedA = container.querySelector("[data-expo-image]");
    expect(renderedA?.getAttribute("data-expo-image")).toBe("img-a");
    expect(renderedA?.getAttribute("data-width")).toBe("400");
    expect(renderedA?.getAttribute("data-height")).toBe("200");

    // Recycle cell to another SVG whose load is still pending: old image must disappear and release.
    await act(async () => {
      rerender("file:///b.svg");
      await Promise.resolve();
    });
    expect(container.querySelector("[data-expo-image]")).toBeNull();
    expect(container.querySelector("[data-loading]")).not.toBeNull();
    expect(imgA.release).toHaveBeenCalledTimes(1);

    // Fail b.svg so fallback records failure, then recycle to a regular PNG still measuring.
    await act(async () => {
      loadB.reject(new Error("decode failed"));
      await Promise.resolve();
    });
    expect(container.querySelector("[data-loading]")).toBeNull();

    await act(async () => {
      rerender("file:///photo.png");
      await Promise.resolve();
    });
    // Image defers mounting until dimensions resolve so Fresco does not lock in resizeMethod="auto".
    expect(container.querySelector("[data-rn-image]")).toBeNull();
    expect(container.querySelector("[data-loading]")).not.toBeNull();

    dimensionsByUri.set("file:///photo.png", { width: 800, height: 600 });
    await act(async () => {
      rerender("file:///photo.png");
      await Promise.resolve();
    });
    const renderedPng = container.querySelector("[data-rn-image]");
    expect(renderedPng?.getAttribute("data-rn-image")).toBe("file:///photo.png");
    expect(renderedPng?.getAttribute("data-resize-method")).toBe("none");

    dimensionsByUri.set("file:///huge.png", { width: 6000, height: 5000 });
    await act(async () => {
      rerender("file:///huge.png");
      await Promise.resolve();
    });
    expect(container.querySelector("[data-rn-image]")?.getAttribute("data-resize-method")).toBe(
      "auto",
    );
  });

  it("releases zero-dimension fallback images without dividing by zero or spinning forever", async () => {
    dimensionsByUri.set("file:///zero.svg", { width: 0, height: 0 });
    dimensionsByUri.set("file:///flat.svg", { width: 0, height: 0 });

    const loadZero = Promise.withResolvers<FakeImageRef>();
    const loadFlat = Promise.withResolvers<FakeImageRef>();
    loadAsync.mockImplementation(({ uri }) =>
      uri === "file:///zero.svg" ? loadZero.promise : loadFlat.promise,
    );

    const { container, rerender } = mountItem("file:///zero.svg");
    const zeroImg: FakeImageRef = { id: "zero", width: 0, height: 0, release: vi.fn() };
    await act(async () => {
      loadZero.resolve(zeroImg);
      await Promise.resolve();
    });

    expect(zeroImg.release).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[data-expo-image]")).toBeNull();
    expect(container.querySelector("[data-loading]")).toBeNull();

    const flatImg: FakeImageRef = { id: "flat", width: 0, height: 100, release: vi.fn() };
    await act(async () => {
      rerender("file:///flat.svg");
      loadFlat.resolve(flatImg);
      await Promise.resolve();
    });

    expect(flatImg.release).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[data-expo-image]")).toBeNull();
    expect(container.querySelector("[data-loading]")).toBeNull();
  });
});
