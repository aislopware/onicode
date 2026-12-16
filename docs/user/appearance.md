# Appearance and themes

On desktop, open **Settings → Appearance** to choose a theme and follow the system
appearance or stay in light or dark mode. To use different themes for light and dark mode, select
the corresponding preview within each theme. Appearance preferences are saved separately on each
device.

On desktop, use **Change theme** in the command palette to select a theme without leaving chat.
Press **Cmd+Option+A** on macOS or **Ctrl+Alt+A** on Windows/Linux to open the theme picker directly.
Use **Change appearance** in the command palette to choose System, Light, or Dark independently of
the theme. **Cmd+Option+Shift+A** on macOS or **Ctrl+Alt+Shift+A** on Windows/Linux cycles through
those modes. Customize these shortcuts under **Settings → Keybindings**.

On mobile, open **Settings → Appearance**. Mobile uses the Onicode theme and has its own text,
code, and terminal preferences. It does not follow custom themes, environment themes, or defaults.

On Android 12 or newer, choose the **Material You** theme in Appearance to use colors from
your wallpaper. Selecting the Onicode theme replaces those colors. Material You
can be selected separately for light and dark appearances.
Android uses **Material You Layout** by default unless you have turned it off in Appearance.
It changes shapes, spacing, and controls independently
of the selected theme.

To replace the desktop interface with your own build or try live edits, see [Custom frontends on desktop](./custom-frontends.md).

## Composer context

Git-backed projects show branch and worktree controls below the composer while you create a thread.
The controls retreat as the composer docks after you send the first message.

Turn on **Composer context** to keep those controls visible after the thread starts. This preference
applies to the desktop app.

## Math

Turn on **Render math** in **Settings → Appearance** to typeset LaTeX in agent replies and
Markdown previews on desktop and mobile. It reads `$…$`, `$$…$$`, `\(…\)`, and `\[…\]`, outside of
code. Fenced `math` blocks also render. Formulas work in tables, including absolute-value bars.
Dollar amounts such as `$5 and $10` stay text; write `\$` to keep any other dollar sign literal.
Wide formulas scroll horizontally while the surrounding text wraps. Copying a formula or
exporting a table preserves the TeX.

The composer and sent prompts do not typeset math, keeping TeX source editable even when rich text
is enabled. The Render math preference is saved separately on each device.

## Motion

The main sidebar, right panel, and terminal drawer open and close immediately by default. Move the
**Panel animations** slider above 0 ms to add motion, up to 400 ms, unless reduced motion is enabled
in your operating system. Moving between threads always snaps to the selected thread's panel state
without replaying its transitions.

In the desktop app, the marks along the left edge of chat follow system audio by default. The minimap appears after your second message. It needs room beside the conversation to animate. Hover over a mark to pause the animation and preview a message. Click to jump to it.

System audio includes calls and alerts. Audio stays on your device and is never saved. Starting sync requires screen access. Video stops immediately. Turn off **Settings → Appearance → Sync minimap to system audio** to stop capture, or turn it back on to retry after granting access.

## Sidebar scenery and weather

On desktop, the landscape behind the sidebar header follows the local sun, moon, and live weather
(clouds, fog, drizzle, light to heavy rain, thunderstorms, wind, and snow).

In warmer regions where snow rarely falls, Onicode compares today's temperature with the location's
3-year historical daily mean distribution (18th percentile, capped at 19.5 °C and at least 2 °C
below the annual average) so genuinely cold winter days still show gentle snowfall without
triggering on mild or warm days.

Configure this under **Settings → Appearance → Advanced**:

- **Sync scenery with weather**: turns live weather sync on or off. Turning it off clears cached
  location and weather data and reverts the landscape to the time-of-day sky.
- **Weather location**: defaults to **Automatic**, which looks up your approximate city from your IP
  address via GeoJS (with ipwho.is as fallback) and snaps back to your OS timezone if a VPN exit is
  in another timezone. Pick a city manually to override location detection.

Live weather, geocoding, and historical climate baselines are provided by
[Open-Meteo](https://open-meteo.com/) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

## Custom themes

On desktop, choose **Create theme** to adjust a palette, or import an Onicode or VS Code
theme. The theme editor's color picker lets you select an area of the app to find the color to
change. Export your theme as JSON to share it. An imported VS Code theme also colors code with its
syntax colors.

### Custom CSS

For a change that colors cannot make, open **Custom CSS** in the theme editor. The CSS is saved with
the theme, applies after Onicode's own styles on desktop, and is included in exports. Use
`.dark` or `:root:not(.dark)` to target one appearance.

Custom CSS cannot load files. `@import`, `image-set()`, and `url()` are ignored, except `url()`
with a `data:` address or an `#id`. This keeps an imported theme from sending what is on your screen
to another site. For a full-size image, use a [background image](#background-image).

Class names in the app change between releases. For rules that keep working, target `data-slot`
and other `data-` attributes, such as `[data-chat-header]` or `[data-slot="button"]`.

If a rule hides something you need, run `onicode theme set onicode` on the server to switch back
to the built-in theme, or press **Cmd+Option+A** on macOS or **Ctrl+Alt+A** on Windows/Linux to
pick another theme.

### Ask an agent

An agent running in the desktop app's local environment in **Full access** mode can restyle Onicode for you (for example, "make Onicode's chat header taller" or "give Onicode a solarized theme"). It publishes an [environment theme](#environment-themes) with colors and CSS, and the desktop app switches to it; it can also switch light, dark, or system mode. Ask the agent to set the built-in `onicode` theme to undo it. It can also arrange thread rows in the sidebar and the mobile thread list (for example, "put the branch on the top line and hide the project name"). Each device applies the layout once; your own later edits in **Settings → Appearance** (mobile: **Settings → Thread rows**) win.

## Environment themes

Environment themes and defaults come from the desktop app's main local environment. With the desktop app's local environment off, they come from the
[background service](./background-service.md) on the same machine while the app is connected to
it. Other connections do not use them.

Select a published theme in **Settings → Appearance** to follow its palette as the server updates
it. **Duplicate** makes an independent copy you can edit. A saved custom theme with the same ID
takes precedence. If the server stops publishing the selected theme, Onicode falls back to its
standard theme.

Run this on the server to set a default and switch the desktop app on that machine to it:

```bash
onicode theme set nightfall
```

A desktop app that is closed applies it when it reconnects. It applies the setting once;
choosing another theme afterward sticks until the next `onicode theme set`. Run the command again to
reapply it, even if the name is unchanged.

`onicode theme set onicode` switches the desktop app back to the built-in theme.
`onicode theme clear` removes the default without changing anyone's current theme. `onicode theme show` lists
the default and published themes.

### Publish a theme

Save a theme exported from Onicode into `~/.onicode/userdata/themes/` on the server, or the `themes`
directory under your custom state directory. The filename supplies the theme ID: `nightfall.json`
can be selected with `onicode theme set nightfall`. Keep the filename stable when updating its colors.
Do not use `system`, `light`, `dark`, or `onicode`.

For an integration that generates a palette, this shorter format also works:

```json
{
  "name": "Nightfall",
  "appearance": "dark",
  "canvas": "#1a1b26",
  "accent": "#7aa2f7",
  "colors": {
    "terminalSelection": "#292e42",
    "error": "#f7768e"
  }
}
```

Set `appearance` to `light` or `dark` and supply hex colors for `canvas` and `accent`. Onicode
generates the rest. The optional `colors` overrides use the names in the theme editor's advanced
view. An optional `css` string adds [custom CSS](#custom-css), up to 50,000 characters. Desktop
0.15.0 and older apply a theme whose CSS is longer than 20,000 characters with its colors only.

Write updates to a temporary file and rename it into place so clients never read a partial theme.
Invalid files are not published.

### Background image

A published theme can have a full-size background image. Ask an agent, for example "use
~/Pictures/wallpaper.jpg as Onicode's background", or save a JPEG, PNG, or WebP file of up to
16 MB beside the theme file: `nightfall.jpg` beside `nightfall.json`. The theme's CSS decides
where the image shows:

```css
[data-workspace-area="conversation"] {
  background: var(--theme-background-image) center / cover no-repeat;
}
```

Delete the image file to remove it.
