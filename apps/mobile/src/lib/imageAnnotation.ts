import { annotatedImageType } from "@onicode/shared/annotationStroke";

import { discardRenderedImage } from "./composerImageFit";
import { uuidv4 } from "./uuid";

const ANNOTATED_JPEG_QUALITY = 0.92;

export interface AnnotationImage {
  readonly uri: string;
  readonly width: number;
  readonly height: number;
}

/**
 * The image upright, as PNG. An SVG image ignores EXIF orientation, so the drawing surface and its
 * capture both show this copy. Delete it with `discardRenderedImage` when editing ends.
 */
export async function prepareAnnotationImage(uri: string): Promise<AnnotationImage> {
  const { ImageManipulator, SaveFormat } = await import("expo-image-manipulator");
  const image = await ImageManipulator.manipulate(uri).renderAsync();
  try {
    const saved = await image.saveAsync({ format: SaveFormat.PNG });
    return { uri: saved.uri, width: saved.width, height: saved.height };
  } finally {
    image.release();
  }
}

/**
 * Stores the captured drawing in the original's format, as desktop does: JPEG and WebP stay,
 * anything else becomes PNG and its name follows. The returned file is the caller's to delete.
 */
export async function encodeAnnotatedImage(
  pngBase64: string,
  original: { readonly name: string; readonly mimeType: string },
): Promise<{ readonly uri: string; readonly name: string; readonly mimeType: string }> {
  const { File, Paths } = await import("expo-file-system");
  const png = new File(Paths.cache, "oni-annotations", `${uuidv4()}.png`);
  png.create({ intermediates: true, overwrite: true });
  await png.write(pngBase64, { encoding: "base64" });
  const output = annotatedImageType(original.name, original.mimeType);
  if (output.mimeType === "image/png") return { uri: png.uri, ...output };
  try {
    const { ImageManipulator, SaveFormat } = await import("expo-image-manipulator");
    const image = await ImageManipulator.manipulate(png.uri).renderAsync();
    try {
      const saved = await image.saveAsync({
        format: output.mimeType === "image/webp" ? SaveFormat.WEBP : SaveFormat.JPEG,
        compress: ANNOTATED_JPEG_QUALITY,
      });
      return { uri: saved.uri, ...output };
    } finally {
      image.release();
    }
  } finally {
    await discardRenderedImage(png.uri);
  }
}
