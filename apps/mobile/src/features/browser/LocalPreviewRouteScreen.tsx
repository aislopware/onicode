import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId } from "@onicode/contracts";
import { normalizePreviewUrl } from "@onicode/shared/preview";
import { msg, useGT } from "gt-react-native";
import { useRef, useState, type ComponentProps, type RefObject } from "react";
import { View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { AppText } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { SignInDialog } from "../../components/ui/SignInDialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { m } from "../../i18n/messages";
import { useEnvironments } from "../../state/environments";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { BrowserChrome } from "./BrowserBar";
import { localPreviewUrlForDevice } from "./browserTabs";
import {
  TunnelWebView,
  type TunnelAuthRequest,
  type TunnelNavigation,
  type TunnelWebViewRef,
} from "./TunnelWebView";
import { tunnelAuthServer } from "./tunnelAuthServer";
import { useLocalPreviewBlocker } from "./useOpenLocalPreview";

type LocalPreviewRouteScreenProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly url: string;
}>;

export function LocalPreviewRouteScreen({ route }: LocalPreviewRouteScreenProps) {
  const navigation = useNavigation();
  return (
    <LocalPreviewScreen
      environmentId={EnvironmentId.make(route.params.environmentId)}
      url={route.params.url}
      onClose={() => navigation.goBack()}
    />
  );
}

/**
 * Another environment's localhost page rendered by this device's own webview, full screen or, with
 * `onMaximize`, in the inspector pane.
 */
export function LocalPreviewScreen(props: {
  readonly environmentId: EnvironmentId;
  readonly url: string;
  readonly onClose: () => void;
  readonly onMaximize?: (url: string) => void;
}) {
  const { environmentId, onMaximize } = props;
  const gt = useGT();
  const initialUrl = forDevice(props.url);
  const environmentLabel =
    useEnvironments().presentationById.get(environmentId)?.entry.target.label ??
    gt("the environment", { $context: "stands in for an environment name in a sentence" });
  const { themeVariables } = useAppearancePreferences();
  const webView = useRef<TunnelWebViewRef>(null);
  const [requested, setRequested] = useState(initialUrl);
  const [page, setPage] = useState<TunnelNavigation | null>(null);
  const [failed, setFailed] = useState(false);
  const [disconnected, setDisconnected] = useState(false);
  const [refusal, setRefusal] = useState<"address" | "conflict" | "outdated" | null>(null);
  const [debug, setDebug] = useState<string | undefined>(undefined);
  const [unsupported, setUnsupported] = useState(false);
  // A chat link, a deep link or a remembered pane can land here when the page can't open.
  const blocker = useLocalPreviewBlocker(environmentId);
  // After a failed load the webview reports no URL, so the address stays on the one asked for.
  const current = (!failed && page?.url) || requested;

  const open = (value: string) => {
    const normalized = normalizedOrNull(value);
    const next = normalized === null ? null : forDevice(normalized);
    if (next === null) {
      Dialog.alert(m(msg("Could not open this address")), m(msg("Enter an http or https URL.")));
      return;
    }
    setFailed(false);
    setRequested(next);
    void webView.current?.loadUrl(next);
  };
  const retry = () => {
    setFailed(false);
    void webView.current?.reload();
  };
  const back = () => void webView.current?.goBack();
  const canGoBack = page?.canGoBack ?? false;
  const pageColor = failed || unsupported || blocker ? null : page?.pageColor || null;
  const failure = refusal ?? (disconnected ? "environment" : "port");

  return (
    // Full screen spans the Duo's rail, so it insets its own sides; the pane is inset already.
    <SafeAreaView
      edges={onMaximize ? [] : ["left", "right"]}
      style={{ flex: 1, backgroundColor: pageColor ?? themeVariables["--color-sheet-solid"] }}
    >
      <BrowserChrome
        scrollsUnderBar
        inPane={onMaximize !== undefined}
        holdExpanded={failed}
        bar={{
          url: current,
          editable: blocker === null,
          canGoBack,
          onClose: props.onClose,
          onBack: back,
          onReload: retry,
          onSubmit: open,
          onMaximize: onMaximize ? () => onMaximize(current) : undefined,
          pageColor,
        }}
      >
        {({ topInset, onScrollDirection }) =>
          blocker ? (
            <View className="flex-1 items-center justify-center">
              <View className="w-full max-w-md">
                <EmptyState
                  variant="plain"
                  title={
                    blocker === "off"
                      ? gt("{environment} doesn't share its localhost", {
                          environment: environmentLabel,
                        })
                      : gt("Can't open {environment}’s localhost pages here", {
                          environment: environmentLabel,
                        })
                  }
                  detail={
                    blocker === "off"
                      ? gt(
                          "The preview tunnel is off there, so its local servers only open in the streamed browser.",
                        )
                      : blocker === "update"
                        ? gt("Update Onicode on {environment} to open them on this device.", {
                            environment: environmentLabel,
                          })
                        : gt(
                            "This connection needs the Use terminals permission. Pair again using a new link with the permissions you need.",
                          )
                  }
                />
              </View>
            </View>
          ) : (
            <>
              <TunnelPage
                key={environmentId}
                ref={webView}
                className="flex-1"
                environmentId={environmentId}
                url={initialUrl}
                topInset={topInset}
                onNavigationChange={(next) => {
                  if (next.loading) setFailed(false);
                  setPage(next);
                }}
                onScrollDirection={onScrollDirection}
                onAccess={(available) => setDisconnected(!available)}
                onLoadError={(failure) => {
                  if (failure.unsupported) return setUnsupported(true);
                  // A link to another port fails with that port's address, not the one typed earlier.
                  if (failure.url) setRequested(failure.url);
                  setDebug(failure.debug);
                  setRefusal(
                    failure.cause === "address" ||
                      failure.cause === "conflict" ||
                      failure.cause === "outdated"
                      ? failure.cause
                      : null,
                  );
                  // Without a cause, a refused tunnel request reported through onAccess stands in.
                  if (failure.cause === "environment" || failure.cause === "port") {
                    setDisconnected(failure.cause === "environment");
                  }
                  setFailed(true);
                }}
              />
              {unsupported ? (
                <View
                  className="absolute inset-0 items-center justify-center"
                  style={{ backgroundColor: themeVariables["--color-sheet-solid"] }}
                >
                  <View className="w-full max-w-md">
                    <EmptyState
                      variant="plain"
                      title={gt("This device can't open localhost pages")}
                      detail={gt(
                        "Update Android System WebView to open them here. You can still use the streamed browser for this tab.",
                      )}
                    />
                  </View>
                </View>
              ) : failed ? (
                // Opaque, so the webview's own error page never shows through the sheet color.
                <View
                  className="absolute inset-0 items-center justify-center"
                  style={{ backgroundColor: themeVariables["--color-sheet-solid"] }}
                >
                  <View className="w-full max-w-md">
                    <EmptyState
                      variant="plain"
                      title={
                        failure === "outdated"
                          ? gt("Can't open {environment}’s localhost pages here", {
                              environment: environmentLabel,
                            })
                          : failure === "conflict"
                            ? gt("Another environment’s page is open")
                            : failure === "environment"
                              ? gt("Not connected to {environment}", {
                                  environment: environmentLabel,
                                })
                              : gt("Can't reach {host}", { host: hostOf(current) })
                      }
                      detail={
                        failure === "outdated"
                          ? gt("Update Onicode on {environment} to open them on this device.", {
                              environment: environmentLabel,
                            })
                          : failure === "conflict"
                            ? gt(
                                "This device shows one environment’s localhost pages at a time. Close the other page, then try again.",
                              )
                            : failure === "address"
                              ? gt(
                                  "This device reaches {environment} only at localhost and 127.0.0.1. Open this address in the streamed browser instead.",
                                  { environment: environmentLabel },
                                )
                              : failure === "environment"
                                ? gt(
                                    "Pages on {environment}’s localhost load through its connection. Try again once it reconnects.",
                                    { environment: environmentLabel },
                                  )
                                : gt(
                                    "Nothing is listening on port {port} on {environment}. Start the server there, then try again.",
                                    { port: portOf(current), environment: environmentLabel },
                                  )
                      }
                      actionLabel={gt("Try again")}
                      onAction={retry}
                    />
                    {debug ? (
                      <AppText
                        selectable
                        className="px-6 text-center font-mono text-xs text-foreground-muted"
                      >
                        {debug}
                      </AppText>
                    ) : null}
                  </View>
                </View>
              ) : null}
            </>
          )
        }
      </BrowserChrome>
    </SafeAreaView>
  );
}

/**
 * The webview and its sites' sign-in prompts, one at a time. A prompt closes once its challenge
 * ends, answered here or given up natively when the page moves on, and goes with the page.
 */
function TunnelPage({
  ref,
  ...props
}: Omit<ComponentProps<typeof TunnelWebView>, "ref" | "onAuthRequest" | "onAuthCancel"> & {
  readonly ref: RefObject<TunnelWebViewRef | null>;
}) {
  const gt = useGT();
  const [asks, setAsks] = useState<readonly TunnelAuthRequest[]>([]);
  const ask = asks[0];
  const end = (requestIds: readonly string[]) =>
    setAsks((current) => current.filter((pending) => !requestIds.includes(pending.requestId)));
  const answer = (requestId: string, username: string | null, password: string | null) => {
    end([requestId]);
    void ref.current?.resolveAuth(requestId, username, password);
  };
  return (
    <>
      <TunnelWebView
        {...props}
        ref={ref}
        onAuthRequest={(request) => setAsks((current) => [...current, request])}
        onAuthCancel={end}
      />
      {ask ? (
        <SignInDialog
          key={ask.requestId}
          title={gt("Sign in to {server}", { server: tunnelAuthServer(ask) })}
          message={ask.realm || undefined}
          onSignIn={(username, password) => answer(ask.requestId, username, password)}
          onCancel={() => answer(ask.requestId, null, null)}
        />
      ) : null}
    </>
  );
}

function portOf(value: string): string {
  try {
    const url = new URL(value);
    return url.port || (url.protocol === "https:" ? "443" : "80");
  } catch {
    return "?";
  }
}

function hostOf(value: string): string {
  try {
    return new URL(value).host;
  } catch {
    return value;
  }
}

// A route URL that is not a web address opens the preview empty, ready for one to be typed.
function forDevice(url: string): string {
  return localPreviewUrlForDevice(url) ?? "";
}

function normalizedOrNull(value: string): string | null {
  try {
    return normalizePreviewUrl(value);
  } catch {
    return null;
  }
}
