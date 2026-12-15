# Voice input

Dictate into the composer instead of typing. The transcript lands in your draft
for review, and only sending the message sends anything to an agent. Dictation
also works in citation comments, diff and file annotations, pull request
comments, replies, and review summaries, and in the desktop app's browser
annotation editor.

On iPhone and Android, voice input transcribes on the device by default. To opt in
to a named environment on that phone, open **Settings → Voice → Transcribe on**. See
[Voice input on mobile](./composer.md#voice-input-on-mobile).

## Send a recording

Turn on **Settings → Voice → Raw audio** on this device to record a message for a model that accepts audio. Press **Send** while recording to stop and send in one step. To review the recording first, press **Stop**. You can remove it or keep typing. When you send, your text and recording go together in one message. The recording skips transcription and transcript cleanup. Once sent, it stays in the thread for playback.

Dictation is the default. It still applies to other editors and models that don’t advertise audio support. You can also attach an existing `.wav` file.

- Codex sends audio to models that advertise audio input.
- [Antigravity](./providers-antigravity.md#skills-and-attachments) supports WAV and other audio formats up to 20 MiB per file.
- [ACP Registry and local ACP agents](./providers-acp.md) that advertise audio prompts receive up to 10 MiB of WAV audio per message. Other files remain available by path.

## Choose where audio goes

These destinations apply to dictation. With **Raw audio**, the WAV can upload to the thread’s environment as soon as it’s attached. The agent receives it when you send the message.

On desktop, you choose where transcription runs.
On first microphone press, the desktop app picks your local computer, downloads its speech model
once, and keeps your audio here. To transcribe on a different environment instead (or if local
transcription is unavailable), open **Settings → Voice** and set **Transcribe with** to the
environment that should transcribe for you.
On a new device, the microphone or dictation shortcut opens that setting from the composer.
Microphone audio recorded on this device is sent to that environment over your
authenticated connection, transcribed there, and discarded. The choice is saved
on this device only, so every device you use asks for it once.
Set it back to **Off** at any time; a recording in progress is discarded.

If the chosen environment goes offline, voice input waits for it. Onicode never
substitutes another environment.

In the desktop app on macOS 26 or later, you can instead choose **Apple Speech**
under **On this Mac**. Audio stays on the Mac and macOS transcribes it. The first
recording in a language can take longer while macOS downloads its speech model.
**Language** set to automatic uses your Mac's language. Silence filtering and
filler-word removal are not available; the dictionary applies only when transcript
cleanup is on.

For cloud dictation, choose **OpenAI**, **Grok Voice Transcribe**, **OpenRouter**, or **ElevenLabs** via the environment
you want to use. If it needs a key, enter one and choose **Save and enable**.
You can also choose a [secret provider](secrets.md) instead of **Value** and enter a
reference. Unlock the vault on that environment before dictating. Anyone with
dictation access to the environment can use the key, but only this device opts in.
If a key is already saved, just confirm the provider. After
you stop, the environment forwards your recording and any vocabulary hints to
the selected provider, which bills its API account. No local model download or chat
subscription is needed. Switch back to **This device** on mobile or **Off** on
desktop to stop sharing. Removing the key stops that provider for everyone
on the environment.

**OpenRouter** works the same way. You can choose **Sign in with OpenRouter** instead of
pasting a key. Dictation starts on a default OpenRouter model, and you can pick another from
its live speech-to-text catalog when you enable it or later under **Manage OpenRouter**.
The model choice is yours alone and needs no settings access, so anyone with
dictation access can pick a different model without touching the saved key.
OpenRouter chooses who runs the model. Onicode requests zero data retention; your
OpenRouter account can also allow safety retention. If no endpoint qualifies,
dictation fails instead of switching models.
Vocabulary hints are not sent to OpenRouter; dictionary spellings are applied
after transcription. If OpenRouter stops listing your model, dictation stops
until you choose another.

## Set up a model

The **Model** line in **Settings → Voice** downloads the selected model. To pick another,
open **Settings → Voice → Advanced → Models**, download a model, and choose **Use model** if it
isn’t already selected. **Test model** lets you try it without sending a message.
If you press the composer microphone on desktop before a model is installed, Onicode starts
downloading the recommended model for you automatically.
The recommendation uses your Voice language, or your system’s preferred languages with **Auto-detect**.

If another app already downloaded one of these models, you don’t need a second copy.
**Download** first looks in Handy’s model folder and the Hugging Face cache on that
environment and uses a copy it finds there instead of downloading. For a copy anywhere
else, on desktop, paste the path of the model file or its folder under the model
list and choose **Use existing**. The path is on the environment
that transcribes, not on the device you are using. Onicode checks that the file is exactly a
model from its list and then uses it in place. Removing the model in Onicode leaves your file
alone; if the other app deletes it, download or link the model again. Files in another
format, such as Core ML, ONNX, or MLX builds of the same model, can’t be used.

Select the languages you dictate in to compare models that support all of them.
Accuracy shows how often the model got words or characters wrong in each
language; speed is the time to transcribe 30 seconds on a reference CPU or GPU,
matching the selected environment's transcription backend. Recommendations use
the same reference tier for every selected language. Choose **All languages** to
browse without a language preference. Filtering does not switch your model.

**Advanced → Recognition** controls GPU or CPU use and when an idle model is unloaded. Use
**Unload now** in **Advanced → Recognition** to free a loaded model from memory while the engine
is idle; the model stays downloaded and selected. Hovering over or focusing the microphone, or
returning to a mobile composer, can load it again before you record; choose **Immediately** to skip
automatic preloading. With
hardware set to **Auto**, a recording that fails on the GPU is retried once on that same
environment's CPU; a GPU you picked yourself reports the error instead. Nothing
is ever retried on another environment. **Streaming transcription** in **Advanced → Recognition**
transcribes while you record so the text is ready sooner; turn it off if your
machine falls behind. The preference is saved on this device and only applies
to models that support native streaming. Other models can process long recordings in chunks at pauses
while you record; models with built-in long-form support transcribe when you stop.

## Dictate

Press the microphone in the composer, or `mod+shift+d` (`mod` is Command on
macOS and Ctrl elsewhere). While you record, the microphone becomes **Stop**: press it
or the shortcut again to put the transcript in your draft without sending; `Esc`
discards the recording and leaves your draft unchanged. Recordings last up to
five minutes. Text is inserted at the cursor or replaces the selection you had
when recording started. You can keep typing, paste text, or mention files in
the chat composer while you dictate; cancelling dictation keeps your edits.
Other editors remain read-only while dictation runs.
Changes that reach the draft meanwhile, such as a cited message, are kept;
the text then goes after your selection instead of replacing it.
A file or thread you paste or drop in meanwhile can be removed by focusing its
chip and pressing Backspace or Delete.

On desktop, a recording in a thread's composer keeps going when you switch to
another thread or open Settings. A pill at the top of the window shows it while
its thread is off screen: stop it there, or click the pill to go back to its
thread. The words land in that thread's draft. Other editors stop their
recording when you leave them.

Pressing **Send** while dictating finishes the recording and sends the draft once
the transcript has been inserted. Cancelling also cancels that queued send. In
the other editors, Save, Comment, Reply, Submit review, or Attach works the
same way, and the shortcut targets the editor that has focus, or the composer
when none does. In the desktop browser's annotation editor, the microphone and
the shortcut work while the page has focus; the page you are annotating never
sees the recording, which runs in Onicode itself.

**Dictation shortcut** in **Settings → Voice → Advanced** picks how the keybinding behaves:
**Auto** tap-toggles or records while held, **Hold** records only while the keys
are down, and **Toggle** always needs a second press. Change the chord itself in
[Keybindings settings](./keybindings.md).

## Improve recognition

To hide the microphone and disable the shortcut, open **Settings → Voice**. On desktop, set **Transcribe with** to **Off** and turn off **Raw audio**. If you leave **Raw audio** on, you can still record for supported models. On mobile, turning off **Enable dictation** disables both modes. Read aloud stays available.

**Settings → Voice** shows what most people change: **Transcribe with**, the model in use
(with a **Download** button if it isn't on disk yet), **Language**, **Your dictionary**,
**Clean up transcripts**, and **Raw audio** (off by default). Everything else is under **Advanced**:
Microphone, Recognition, Models, the project dictionary, and cleanup options. Settings search opens
**Advanced** for you.

- **Language** picks what you speak. **Auto** lets a multilingual model detect
  it. Models that translate offer **Translate to English** under **Advanced → Recognition**.
- **Your dictionary** holds names and terms the model should get right. Add an alias
  under a term when transcription keeps producing a particular misspelling.
  Your dictionary is saved on this device. The name of the project you dictate
  in is sent along as a hint.
- **Project dictionary** (**Advanced → Dictionary**) is vocabulary saved with a project on its
  environment, so everyone who dictates in that project gets the same spellings. Pick the
  project at the top of Settings to edit it; with an environment selected, the
  entries apply to every project there. Project spellings win when they overlap
  your personal dictionary. Each recording carries up to 100 entries from the
  two combined.
- **Silence filtering** (**Advanced → Recognition**) is on by default. Your chosen environment
  skips non-speech audio before transcription. Turn it off to keep those sections. Filtering
  happens after upload: it does not grant permission to send audio or reduce how much is sent.
- **Remove filler words** (**Advanced → Recognition**) drops hesitation sounds from finished
  transcripts.

Language and these preferences travel with each recording to the chosen
environment; nothing else about the project is sent.

## Clean up transcripts

**Transcript cleanup** is a separate choice and is off by default. When on, the
finished transcript and up to 1,024 characters each from before, inside, and
after your selection are sent to the cleanup model on the draft's environment,
which fixes punctuation, numbers, and spoken corrections such as "make it 42,
sorry, 24". Depending on the model, that can involve an external service. Audio is never
sent to it. Use the built-in instructions or write your own, press **Skip**
while cleanup runs to insert the raw transcript, and if cleanup fails the raw
transcript is inserted.

Cleanup uses the environment's text generation model unless you pick a
**Cleanup model** for that environment under **Advanced → Cleanup**, for example
a cheaper or faster one. It can be a text generator instead of a coding agent; see
[text generation models](./text-generation.md).

If cleanup misses the way you correct yourself, set a **Correction cue**: the
word or phrase you say to flag a correction, such as "scratch that". Cleanup
applies the correction only where the context shows one and drops the cue, and
the model hears the cue as a dictionary hint.

## Test and troubleshoot

In **Settings → Voice → Advanced → Microphone** on desktop (or **Settings → Voice → Advanced →
Microphones** on mobile), voice input uses the first connected microphone in the **Microphone**
list. A microphone joins the list below System default the first time it is seen, so nothing
changes until you move it up. If a preferred microphone is unplugged, the next connected one is
used.

**Test microphone** records from that microphone for up to ten seconds and
plays it back; the audio stays on this device and is never transcribed, so silent playback
points at the microphone. **Test model** on the selected model shows a transcript using the
same environment, language, and dictionary as the composer, but skips transcript
cleanup even when it is on, so you see what the model heard.
