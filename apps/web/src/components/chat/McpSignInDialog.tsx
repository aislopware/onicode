import { mcpAuthorizationRequest } from "@onicode/shared/mcpAuthorizationRequest";
import { T, useGT } from "gt-react";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "~/icons";
import { useEffect, useId, useRef, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";

/** A step's outcome: the page to approve on (null: already signed in), or why it failed. */
export type McpSignInStep<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly message: string };

type SignIn =
  | { readonly phase: "starting" }
  | { readonly phase: "ready" | "finishing"; readonly url: string }
  | { readonly phase: "failed"; readonly url: string | null; readonly message: string };

/** Whether this desktop can receive the page's loopback redirect itself (RFC 8252). */
function relayable(url: string) {
  if (window.desktopBridge === undefined) return false;
  try {
    mcpAuthorizationRequest(url);
    return true;
  } catch {
    return false;
  }
}

/**
 * The sign-in for an MCP server: the user approves in a browser. On desktop the redirect lands on
 * this computer and goes to the environment over its connection, wherever it runs; otherwise, or
 * when that fails, the user pastes the address the browser landed on. Callers decide who signs in,
 * the agent or Onicode.
 */
export function useMcpSignInDialog(
  options: {
    readonly server: string;
    readonly start: () => Promise<McpSignInStep<string | null>>;
    readonly complete: (callbackUrl: string) => Promise<McpSignInStep<unknown>>;
  } | null,
) {
  const gt = useGT();
  const formId = useId();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const [signIn, setSignIn] = useState<SignIn | null>(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  // Counts attempts, so a result that lands after a close or a restart changes nothing.
  const attempt = useRef(0);
  // The page whose redirect this computer is waiting for.
  const relaying = useRef<string | null>(null);
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- frees the desktop's loopback listener when the dialog's owner unmounts mid-sign-in
  useEffect(
    () => () => {
      if (relaying.current !== null) {
        void window.desktopBridge?.cancelMcpOAuthCallback(relaying.current).catch(() => undefined);
      }
    },
    [],
  );
  // A second thread may report the same failure while the browser is open.
  const [active, setActive] = useState<typeof options>(null);

  const close = () => {
    attempt.current += 1;
    if (
      signIn !== null &&
      signIn.phase !== "starting" &&
      signIn.url !== null &&
      relayable(signIn.url)
    ) {
      void window.desktopBridge?.cancelMcpOAuthCallback(signIn.url).catch(() => undefined);
    }
    setSignIn(null);
    setActive(null);
  };
  const done = (server: string) => {
    close();
    toastManager.add({ type: "success", title: gt`Signed in to ${{ server }}` });
  };
  const begin = async () => {
    const flow = active ?? options;
    if (!flow) return;
    const current = ++attempt.current;
    setActive(flow);
    setSignIn({ phase: "starting" });
    setCallbackUrl("");
    const result = await flow.start();
    if (current !== attempt.current) return;
    if (!result.ok) {
      setSignIn({ phase: "failed", url: null, message: result.message });
    } else if (result.value === null) {
      done(flow.server);
    } else {
      setSignIn({ phase: "ready", url: result.value });
    }
  };
  const finish = async (url: string, received?: string) => {
    const callback = (received ?? callbackUrl).trim();
    if (!active || callback.length === 0) return;
    const current = attempt.current;
    setSignIn({ phase: "finishing", url });
    const result = await active.complete(callback);
    if (current !== attempt.current) return;
    if (!result.ok) {
      setSignIn({ phase: "failed", url, message: result.message });
    } else {
      done(active.server);
    }
  };
  const url = signIn !== null && signIn.phase !== "starting" ? signIn.url : null;
  const openSignInPage = async (page: string) => {
    const receive = window.desktopBridge?.receiveMcpOAuthCallback;
    if (receive === undefined || !relayable(page)) {
      void ensureLocalApi().shell.openExternal(page);
      return;
    }
    // Already waiting for this page's redirect: the user closed the tab, so open it again.
    if (relaying.current === page) {
      void ensureLocalApi().shell.openExternal(page);
      return;
    }
    const current = attempt.current;
    relaying.current = page;
    await receive(page)
      .then(async (callback) => {
        if (current !== attempt.current) return;
        setCallbackUrl(callback);
        await finish(page, callback);
      })
      .catch((error: unknown) => {
        if (current !== attempt.current) return;
        // The port may be taken, or the browser is on another device: pasting still works.
        toastManager.add({
          type: "warning",
          title: gt`Paste the address your browser opened to finish`,
          description: error instanceof Error ? error.message : undefined,
        });
      });
    if (relaying.current === page) relaying.current = null;
  };

  const dialog = active && (
    <Dialog
      open={signIn !== null}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{gt`Sign in to ${{ server: active.server }}`}</DialogTitle>
          <DialogDescription>
            <T>
              Approve access in your browser. Onicode finishes on its own when the browser is on
              this computer; otherwise the browser opens a page that may not load: copy that page's
              address and paste it here.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {signIn?.phase === "starting" ? (
            <p className="text-sm text-muted-foreground">
              <T>Starting the sign-in…</T>
            </p>
          ) : null}
          {url !== null ? (
            <form
              id={formId}
              className="grid gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                void finish(url);
              }}
            >
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" size="sm" onClick={() => void openSignInPage(url)}>
                  <ExternalLinkIcon aria-hidden />
                  <T>Open sign-in page</T>
                </Button>
                <Button variant="ghost" size="sm" onClick={() => copyToClipboard(url)}>
                  {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
                  <T>Copy link</T>
                </Button>
              </div>
              <label className="grid gap-1.5 text-sm">
                <T>Address of the page your browser opened</T>
                <Input
                  // Browsers can hide `http://`, which the environment adds back.
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  value={callbackUrl}
                  maxLength={16_384}
                  disabled={signIn?.phase === "finishing"}
                  onChange={(event) => setCallbackUrl(event.target.value)}
                />
              </label>
            </form>
          ) : null}
          {signIn?.phase === "failed" ? (
            <p role="alert" className="mt-3 text-sm text-destructive-foreground">
              {signIn.message}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={close}>
            <T>Cancel</T>
          </Button>
          {url === null && signIn?.phase === "failed" ? (
            <Button onClick={() => void begin()}>
              <T>Try again</T>
            </Button>
          ) : (
            <Button
              type="submit"
              form={formId}
              disabled={
                url === null || signIn?.phase === "finishing" || callbackUrl.trim().length === 0
              }
            >
              <T>Finish sign-in</T>
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );

  return { begin, dialog };
}
