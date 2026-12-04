/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./onicode.ts";

declare global {
  interface Window {
    sideChatSendReply: Promise<string>;
    sideChatReconnected: Promise<void>;
    __cleanupSideChatReconnectScenario?: () => void;
  }
}

const ACTIVE_KEY = "__e2eSideChatLostSend";

test(
  "An accepted side chat does not come back as an unsent prompt after reconnecting",
  WEB,
  async ({ onicode, app, browser, screen }) => {
    const project = await onicode.project("demo");
    await onicode.open();
    await browser.locator("[data-chat-provider-model-picker-label]").first().tap();
    await screen.getByRole("option", /Multi turn/).waitFor();
    await browser.keyboard.press("Escape");
    const parent = await onicode.thread({ project, title: "Main work", messages: ["Start"] });
    await browser.evaluate(
      ({ key, token }) => {
        sessionStorage.setItem(key, token);
        return null;
      },
      { key: ACTIVE_KEY, token: parent.threadId },
    );
    await browser.addInitScript(
      ({ key, token }) => {
        if (sessionStorage.getItem(key) !== token) return;
        const sendReply = Promise.withResolvers<string>();
        const reconnected = Promise.withResolvers<void>();
        window.sideChatSendReply = sendReply.promise;
        window.sideChatReconnected = reconnected.promise;
        let firstSendSocket: WebSocket | undefined;
        let firstCommandId: string | undefined;
        let lostReplies = 0;
        let active = true;
        const NativeWebSocket = window.WebSocket;
        window.__cleanupSideChatReconnectScenario = () => {
          active = false;
          sessionStorage.removeItem(key);
          if (window.WebSocket !== NativeWebSocket) {
            window.WebSocket = NativeWebSocket;
          }
          Reflect.deleteProperty(window, "sideChatSendReply");
          Reflect.deleteProperty(window, "sideChatReconnected");
          Reflect.deleteProperty(window, "__cleanupSideChatReconnectScenario");
        };
        window.WebSocket = class extends NativeWebSocket {
          private sendRequestId: string | undefined;
          constructor(...args: ConstructorParameters<typeof WebSocket>) {
            super(...args);
            this.addEventListener("message", (event) => {
              if (!active || this.sendRequestId === undefined) return;
              const reply = [JSON.parse(String(event.data))]
                .flat()
                .find(
                  (frame) =>
                    frame._tag === "Exit" && String(frame.requestId) === this.sendRequestId,
                );
              if (!reply) return;
              this.sendRequestId = undefined;
              event.stopImmediatePropagation();
              lostReplies += 1;
              this.close();
              sendReply.resolve(reply.exit._tag);
            });
          }
          override send(data: Parameters<WebSocket["send"]>[0]) {
            if (active && typeof data === "string") {
              const request = JSON.parse(data);
              if (
                lostReplies < 3 &&
                request.tag === "orchestration.dispatchCommand" &&
                request.payload?.type === "message.dispatch" &&
                request.payload?.text === "What should we check?" &&
                (firstCommandId === undefined || request.payload.commandId === firstCommandId)
              ) {
                firstSendSocket ??= this;
                firstCommandId ??= request.payload.commandId;
                this.sendRequestId = String(request.id);
              }
              if (
                firstSendSocket !== undefined &&
                this !== firstSendSocket &&
                request.tag === "orchestration.subscribeThread"
              ) {
                this.addEventListener("message", () => reconnected.resolve(), { once: true });
              }
            }
            super.send(data);
          }
        };
      },
      { key: ACTIVE_KEY, token: parent.threadId },
    );

    try {
      await onicode.open(parent);
      await screen.getByText("first fixture turn complete", { exact: false }).waitFor();
      const composer = screen.getByRole("textbox", "Message Main work");
      const prompt = "/side What should we check?";
      await composer.fill(prompt);
      await composer.press("Enter");
      const reply = await browser.evaluate(() => window.sideChatSendReply);
      if (reply !== "Success")
        throw new Error("The server did not accept the first side chat message");
      await browser.evaluate(() => window.sideChatReconnected.then(() => null));

      const restored = await browser.evaluate(async (prompt) => {
        const readOutcome = () => {
          const parentComposer = [
            ...document.querySelectorAll('[data-testid="composer-editor"]'),
          ].find((editor) => !editor.closest("[data-side-chat-pane]"));
          const question = prompt.replace("/side ", "");
          // In Onicode, `/side` intentionally keeps the question in the parent composer until the
          // side chat starts; an error banner means the send gave up while leaving it unsent.
          const failed =
            document.querySelector('.chat-banner-lane [data-variant="error"]') !== null;
          if (failed && parentComposer?.textContent?.includes(question)) return true;
          const sentQuestion = [
            ...document.querySelectorAll("[data-side-chat-pane] [data-user-message-bubble]"),
          ].some((bubble) => bubble.textContent?.includes(question));
          if (sentQuestion && parentComposer?.textContent === "") return false;
        };
        const outcome = readOutcome();
        if (outcome !== undefined) return outcome;
        return new Promise<boolean>((resolve) => {
          const observer = new MutationObserver(() => {
            const outcome = readOutcome();
            if (outcome === undefined) return;
            observer.disconnect();
            resolve(outcome);
          });
          observer.observe(document.body, { childList: true, characterData: true, subtree: true });
        });
      }, prompt);
      await app.screenshot("side-chat-after-reconnect");
      expect(restored).toBe(false);
    } finally {
      await browser.evaluate((key) => {
        window.__cleanupSideChatReconnectScenario?.();
        sessionStorage.removeItem(key);
        return null;
      }, ACTIVE_KEY);
    }
  },
);
