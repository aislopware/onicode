import type { EnvironmentId } from "@onicode/contracts";
import { requireNativeModule, requireNativeView } from "expo";
import { useRef, type Ref } from "react";
import {
  Platform,
  StyleSheet,
  View,
  type NativeSyntheticEvent,
  type ViewProps,
} from "react-native";

import { readPreviewTunnelUrl } from "../../state/previewTunnel";

export interface TunnelNavigation {
  readonly url: string;
  readonly title: string;
  readonly loading: boolean;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  /** iOS only: the page's theme-color, else its background, as #rrggbb; empty when unknown. */
  readonly pageColor?: string;
}

/** A site's HTTP sign-in challenge, held until `resolveAuth` answers it or `onAuthCancel`. */
export interface TunnelAuthRequest {
  readonly requestId: string;
  /** iOS: scheme, host and port as the page sees them. Android: the host alone. */
  readonly origin: string;
  /** The site's own text, empty when it sent none. */
  readonly realm: string;
  /** Android only: the http(s) origins the page requested, to name the host's scheme and port. */
  readonly origins?: readonly string[];
}

const TUNNEL_FAILURE_CAUSES = ["environment", "port", "outdated", "address", "conflict"] as const;
type TunnelFailureCause = (typeof TUNNEL_FAILURE_CAUSES)[number];

export interface TunnelWebViewRef {
  readonly loadUrl: (url: string) => Promise<void>;
  readonly goBack: () => Promise<void>;
  readonly goForward: () => Promise<void>;
  readonly reload: () => Promise<void>;
  /** Null cancels, and the page shows the site's 401 response. */
  readonly resolveAuth: (
    requestId: string,
    username: string | null,
    password: string | null,
  ) => Promise<void>;
}

const PreviewTunnel = requireNativeModule<{
  resolveAccess(requestId: string, url: string | null): void;
}>("OniPreviewTunnel");

const NativeTunnelWebView = requireNativeView<
  ViewProps & {
    readonly ref?: Ref<TunnelWebViewRef>;
    readonly environmentId: string;
    readonly url: string;
    readonly topInset?: number;
    readonly onAccessRequest: (event: NativeSyntheticEvent<{ requestId: string }>) => void;
    readonly onNavigationChange: (event: NativeSyntheticEvent<TunnelNavigation>) => void;
    readonly onLoadError: (
      event: NativeSyntheticEvent<{
        code: number;
        description: string;
        url: string;
        debug?: string;
        cause?: string;
        unsupported?: boolean;
      }>,
    ) => void;
    readonly onPageScroll: (event: NativeSyntheticEvent<{ y: number }>) => void;
    readonly onAuthRequest: (event: NativeSyntheticEvent<TunnelAuthRequest>) => void;
    readonly onAuthCancel: (event: NativeSyntheticEvent<{ requestIds: string[] }>) => void;
  }
>("OniPreviewTunnel");

/** A native webview whose localhost is the environment's loopback, reached through its tunnel. */
export function TunnelWebView({
  environmentId,
  url,
  ref,
  onNavigationChange,
  onLoadError,
  onScrollDirection,
  onAccess,
  onAuthRequest,
  onAuthCancel,
  topInset,
  ...props
}: ViewProps & {
  readonly environmentId: EnvironmentId;
  readonly url: string;
  readonly ref?: Ref<TunnelWebViewRef>;
  readonly onNavigationChange: (navigation: TunnelNavigation) => void;
  /**
   * `url` is the address that failed, or empty when the platform does not report it.
   * `unsupported` means this device's webview cannot route localhost at all; Android only.
   */
  readonly onLoadError: (failure: {
    readonly url: string;
    readonly unsupported: boolean;
    readonly description: string;
    /** What the native proxy saw, shown with the error so a report carries it. iOS only. */
    readonly debug?: string;
    /**
     * Environment out of reach (`environment`), nothing on the port (`port`), or an Onicode
     * server without the tunnel (`outdated`). iOS: `address` for a loopback address the
     * environment doesn't carry. Android: `conflict` while another environment's page is open.
     */
    readonly cause?: TunnelFailureCause;
  }) => void;
  /** A site asks to sign in; answer through the ref's `resolveAuth`. */
  readonly onAuthRequest: (request: TunnelAuthRequest) => void;
  /** The page moved on or went, so these requests need no answer and their prompts close. */
  readonly onAuthCancel: (requestIds: readonly string[]) => void;
  /** Whether the last connection could get into the environment's tunnel at all. */
  readonly onAccess?: (available: boolean) => void;
  /** iOS only: room at the top the page scrolls under, for a bar laid over it. */
  readonly topInset?: number;
  /** Reported every few dozen points the page scrolls; "up" also at the top. */
  readonly onScrollDirection?: (direction: "up" | "down") => void;
}) {
  const scrollY = useRef(0);
  // Styling goes on a plain View: a native view from `requireNativeView` ignores className.
  return (
    <View {...props}>
      <NativeTunnelWebView
        style={StyleSheet.absoluteFill}
        ref={ref}
        environmentId={environmentId}
        url={url}
        {...(Platform.OS === "ios" ? { topInset: topInset ?? 0 } : {})}
        onAccessRequest={({ nativeEvent }) => {
          void readPreviewTunnelUrl(environmentId).then((tunnelUrl) => {
            onAccess?.(tunnelUrl !== null);
            PreviewTunnel.resolveAccess(nativeEvent.requestId, tunnelUrl);
          });
        }}
        onNavigationChange={({ nativeEvent }) => onNavigationChange(nativeEvent)}
        onAuthRequest={({ nativeEvent }) => onAuthRequest(nativeEvent)}
        onAuthCancel={({ nativeEvent }) => onAuthCancel(nativeEvent.requestIds)}
        onPageScroll={({ nativeEvent }) => {
          const down = nativeEvent.y > 0 && nativeEvent.y > scrollY.current;
          scrollY.current = nativeEvent.y;
          onScrollDirection?.(down ? "down" : "up");
        }}
        onLoadError={({ nativeEvent }) =>
          onLoadError({
            url: nativeEvent.url,
            unsupported: nativeEvent.unsupported === true,
            description: nativeEvent.description,
            debug: nativeEvent.debug,
            cause: TUNNEL_FAILURE_CAUSES.find((cause) => cause === nativeEvent.cause),
          })
        }
      />
    </View>
  );
}
