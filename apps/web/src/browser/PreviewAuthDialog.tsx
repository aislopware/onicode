import { useAtomValue } from "@effect/atom-react";
import type { DesktopPreviewAuthRequest } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";

const NO_REQUESTS: ReadonlyArray<DesktopPreviewAuthRequest> = [];

/** HTTP auth challenges of the desktop tabs, as main last reported them. */
export const previewAuthRequestsAtom = Atom.make(
  Stream.callback<ReadonlyArray<DesktopPreviewAuthRequest>>((queue) =>
    Effect.gen(function* () {
      const bridge = typeof window === "undefined" ? undefined : window.desktopBridge?.preview;
      if (!bridge) return yield* Effect.never;
      let changed = false;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          bridge.onAuthRequests((requests) => {
            changed = true;
            Queue.offerUnsafe(queue, requests);
          }),
        ),
        (unsubscribe) => Effect.sync(unsubscribe),
      );
      // A challenge can be waiting from before this window loaded; a failed read keeps the pushes.
      const initial = yield* Effect.option(
        Effect.tryPromise({
          try: () => bridge.listAuthRequests(),
          catch: () => "unavailable" as const,
        }),
      );
      if (!changed && Option.isSome(initial)) Queue.offerUnsafe(queue, initial.value);
      return yield* Effect.never;
    }),
  ),
  { initialValue: NO_REQUESTS },
).pipe(Atom.keepAlive, Atom.withLabel("desktop:preview-auth-requests"));

const answer = (
  requestId: string,
  credentials: { readonly username: string; readonly password: string } | null,
) => void window.desktopBridge?.preview?.resolveAuthRequest(requestId, credentials);

/** Asks for the username and password a desktop tab's site challenged for, one at a time. */
export function PreviewAuthDialog({
  tabTitle,
}: {
  readonly tabTitle: (tabId: string) => string | null;
}) {
  const requests = AsyncResult.getOrElse(useAtomValue(previewAuthRequestsAtom), () => NO_REQUESTS);
  const request = requests[0];
  // The answered challenge stays on screen while the dialog animates out.
  const [shown, setShown] = useState(request);
  if (request !== undefined && request.requestId !== shown?.requestId) setShown(request);
  return (
    <Dialog
      open={request !== undefined}
      onOpenChange={(open) => {
        if (!open && request) answer(request.requestId, null);
      }}
    >
      <DialogPopup className="max-w-md">
        {shown ? (
          <PreviewAuthForm key={shown.requestId} request={shown} tabTitle={tabTitle(shown.tabId)} />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function PreviewAuthForm({
  request,
  tabTitle,
}: {
  readonly request: DesktopPreviewAuthRequest;
  readonly tabTitle: string | null;
}) {
  const gt = useGT();
  const id = useId();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        answer(request.requestId, { username, password });
      }}
    >
      <DialogHeader>
        <DialogTitle>{gt("Sign in to {server}", { server: request.origin })}</DialogTitle>
        {request.realm ? <DialogDescription>{request.realm}</DialogDescription> : null}
        {tabTitle ? (
          <DialogDescription>
            {gt("Asked by the tab “{title}”", { title: tabTitle })}
          </DialogDescription>
        ) : null}
      </DialogHeader>
      <DialogPanel>
        <div className="grid gap-4">
          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-username`}>{gt("Username")}</Label>
            <Input
              id={`${id}-username`}
              autoComplete="off"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              autoFocus
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-password`}>{gt("Password")}</Label>
            <Input
              id={`${id}-password`}
              type="password"
              autoComplete="off"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </div>
        </div>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" />}>
          <T>Cancel</T>
        </DialogClose>
        <Button type="submit">{gt("Sign in")}</Button>
      </DialogFooter>
    </form>
  );
}
