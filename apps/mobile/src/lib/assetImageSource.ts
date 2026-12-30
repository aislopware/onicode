import { assetImageCacheKey } from "@onicode/client-runtime/state/asset-image-cache-key";
import type { AssetResource } from "@onicode/contracts/assets";
import type { EnvironmentId } from "@onicode/contracts/baseSchemas";
import type { ImageSource } from "expo-image";

export function assetImageSource(
  environmentId: EnvironmentId,
  resource: AssetResource,
  uri: string,
  fileRevision?: string,
): ImageSource {
  const cacheKey = assetImageCacheKey(environmentId, resource, fileRevision);
  return cacheKey === undefined ? { uri } : { uri, cacheKey };
}
