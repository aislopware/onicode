/// <reference lib="dom" />
import type { EnvironmentSpeechModel, EnvironmentSpeechStatus } from "@onicode/contracts/speech";
import { expect } from "e2e";

import { test, WEB } from "./onicode.ts";

declare global {
  interface Window {
    voiceSetupDevices: {
      holdNext: () => void;
      held: Promise<void>;
      replaceMicrophone: () => void;
      releaseOld: () => Promise<void>;
    };
  }
}

test(
  "Voice setup keeps the current microphone after an older refresh finishes",
  WEB,
  async ({ onicode, app, browser, screen }) => {
    const project = await onicode.project("demo");
    const thread = await onicode.thread({ project, title: "Voice notes", messages: ["first"] });

    const model = {
      id: "scenario-speech",
      name: "Scenario speech model",
      description: "",
      size: 1_048_576,
      languages: ["en", "fr", "de"],
      accuracy: 1,
      speed: 1,
      recommended: true,
      supportsStreaming: false,
      supportsLanguageDetection: true,
      supportsTranslation: false,
      active: false,
      state: "downloadable",
    } satisfies EnvironmentSpeechModel;
    let installed = false;
    let downloadAttempts = 0;
    await browser.route(/\/api\/voice\/status$/, (route) => {
      const status = {
        supported: true,
        state: installed ? "ready" : "missing-model",
        modelId: model.id,
        model: model.name,
        size: model.size,
        supportsStreaming: false,
        supportsTranslation: false,
        acceleration: "cpu",
        benchmarkTier: "cpu",
        modelUnloadTimeout: "never",
        gpuDevices: [],
      } satisfies EnvironmentSpeechStatus;
      return route.fulfill({ json: status });
    });
    await browser.route(/\/api\/voice\/models(?:\?|$)/, (route) =>
      route.fulfill({
        json: { models: [installed ? { ...model, active: true, state: "installed" } : model] },
      }),
    );
    await browser.route(/\/api\/voice\/models\/download$/, (route) => {
      downloadAttempts += 1;
      // Fail the first inline setup download so the VoiceInputSetup dialog opens for retry.
      if (downloadAttempts === 1) {
        return route.fulfill({
          status: 500,
          json: { error: "Temporary voice model download failure" },
        });
      }
      installed = true;
      return route.fulfill({
        json: { models: [{ ...model, active: true, state: "installed" }] },
      });
    });

    await browser.addInitScript(() => {
      const media = navigator.mediaDevices;
      if (!media) return;
      const oldMicrophone = { kind: "audioinput", deviceId: "desk", label: "Desk microphone" };
      const newMicrophone = { kind: "audioinput", deviceId: "usb", label: "USB microphone" };
      const { promise: held, resolve: markHeld } = Promise.withResolvers<void>();
      const { promise: old, resolve: release } =
        Promise.withResolvers<Array<typeof oldMicrophone>>();
      let holdNext = false;
      let current = oldMicrophone;
      Object.defineProperty(media, "enumerateDevices", {
        configurable: true,
        value: () => {
          if (!holdNext) return Promise.resolve([current]);
          holdNext = false;
          markHeld();
          return old;
        },
      });
      window.voiceSetupDevices = {
        holdNext: () => {
          holdNext = true;
        },
        held,
        replaceMicrophone: () => {
          current = newMicrophone;
          media.dispatchEvent(new Event("devicechange"));
        },
        releaseOld: async () => {
          release([oldMicrophone]);
          // Let enumeration and its React update settle before inspecting the picker.
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          );
        },
      };
    });

    await onicode.open(thread);
    const voice = screen.getByRole("button", "Start voice input");
    await voice.tap();

    const retryDownload = screen.getByRole("button", "Try again", { exact: true });
    await retryDownload.waitFor();
    await browser.evaluate(() => {
      window.voiceSetupDevices.holdNext();
      return null;
    });
    await retryDownload.tap();
    await screen.getByText("Voice input is ready", { exact: true }).waitFor();
    await browser.evaluate(async () => {
      await window.voiceSetupDevices.held;
      window.voiceSetupDevices.replaceMicrophone();
      return null;
    });
    await screen.getByRole("combobox", "Microphone", { exact: true }).tap();
    const connected = screen.getByRole("option", "USB microphone", { exact: true });
    await connected.waitFor();

    await browser.evaluate(async () => {
      await window.voiceSetupDevices.releaseOld();
      return null;
    });
    await app.screenshot("microphones-after-both-refreshes");
    const labels = await browser.evaluate(() =>
      Array.from(
        document.querySelectorAll('[role="listbox"] [role="option"]'),
        (option) => option.textContent?.trim() ?? "",
      ),
    );
    expect(labels, "The microphone picker lists only the current devices").toEqual([
      "System default",
      "USB microphone",
    ]);
  },
);
