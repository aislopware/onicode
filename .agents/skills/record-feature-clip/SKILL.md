---
name: record-feature-clip
description: Record a short clip of an Onicode feature in the real app, for a PR or a "what's new" highlight. For a polished announcement video use launch-video.
---

# Record a feature clip

One feature of the real app in under 12 seconds and 1.5 MB, with every step visible. Watch the clip and look at the poster before sharing: nothing private, blank or stale. Re-record a rough take.

- Never record `~/.onicode/userdata`, real repositories, names, tokens, or anything from the user's account: use isolated dev state with fictional projects, as in [test-oni-app](../test-oni-app/SKILL.md).
- Record in a background tab of your own (`preview_open` with `open: false`, `reuseExistingTab: false`) at 1280x800, passing its `tabId` on every call, and close it afterwards. Record between `preview_recording_start` and `preview_recording_stop`, once the screen is settled.
- `vp run clip:whats-new <recording> --gif` trims it and writes the MP4, poster and GIF. When it fails for being over budget, record fewer steps; never raise the limits.
- Upload the files as PR evidence; never commit them.
