# Web UI

## Primitives

Controls come from [`components/ui`](../../apps/web/src/components/ui), and those exports own
their look. Pick a `variant` or `size`; do not restyle one with `className`. If none fits and the
look is a generic concept, add a variant to the component; a look that belongs to one feature stays
in that feature's own component, not in `components/ui`. Layout classes (width, flex, margin,
position) belong on the parent. `shadcn/no-restyle` fails lint on violations.

Don't style a raw `<button>`, `<input>`, `<select>`, or `<textarea>` to look like a control a
primitive provides. Raw elements are right when the element isn't that control: semantic rows, tabs,
resize handles, swatches, editor surfaces, anything whose behavior or geometry differs by design.

## Styles

Style with Tailwind classes in the component that renders the element.

- Global CSS, in [`index.css`](../../apps/web/src/index.css) or any other stylesheet, is only for
  what classes on the owning component can't express: generated Markdown or imperative DOM, custom
  elements and shadow roots, animations, runtime theme variables, and browser or Electron
  integration.
- No `style={{ ... }}` or inline `<style>` for static values a class covers. Values computed at
  runtime are fine.
- Theme-only rules use `@variant dark` and `@variant light`, not `.dark` selectors.
- Text has four greys: `text-foreground`, `text-foreground/80` for softened text,
  `text-muted-foreground` for secondary text, including the description under a label, and
  `text-subtle-foreground` for placeholders and hints only: it is under 4.5:1, too faint for a
  sentence. Borders are hairlines (`border` is 0.5px) in three strengths: `border-border` for
  dividers and cards, `border-border-2` for controls and popups, `border-border-3` for a small
  control that must read on a card, such as a checkbox. Don't put another opacity on these
  colours; each extra step is a grey nobody can tell apart, and the faint ones fail contrast. To
  dim a state, use `opacity-*` on the element.
- Selection is a wash, not a lift: a selected row, tab or toggle takes `bg-accent` (sidebar rows
  take `bg-sidebar-row-active`) and hover is the same wash, lighter. Only a surface that really
  sits above its ground is raised (a segmented thumb in its track, a floating toolbar, a card, a
  popup), and a raised surface always has an edge: `shadow-raised` draws a hairline ring and a
  short drop in light and an inner light hairline in dark. A lighter fill with no edge reads as a
  flat patch.
- A control's height sits on the element that draws its border. A hairline is one device pixel,
  so a height added up from content plus borders differs between 1x and 2x displays.
- Focus is `focus-visible:outline-ring-inset`: a 2px outline inside the control, no glow. A
  filled control sets `--focus-ring` to its text colour and `--focus-ring-offset` to `-3px`, so
  a line of fill frames the ring on a ground of the ring's colour. A checkbox, radio or switch
  has no room inside and draws it outside (`1px`, switch `2px`).

## Composition

The composer banners are the reference.

- [`ComposerBanner.tsx`](../../apps/web/src/components/chat/ComposerBanner.tsx) exports one object
  of small slots. Slots own their classes, take `className`, and spread the rest of their props,
  merging classes with `cn`. Variants and density are props on `Root`. A slot that needs a control
  renders `Button`.
- [`ComposerBannerStack.tsx`](../../apps/web/src/components/chat/ComposerBannerStack.tsx) composes
  the slots and owns only stack behavior: priority, expand and collapse, dismiss transitions.

Build new UI the same way. Compose or extend a component instead of copying its markup and classes.
When a call site repeats a treatment another one already uses, make it a variant or a slot on the
shared component. A new composer banner or notice uses the `ComposerBanner` slots.

## Handlers in large components

V8 gives every closure created in one render a single shared scope. A memoized handler keeps
the scope of the render that created it, and that scope holds the other memoized values of that
render. When handlers in one component change at different times, each keeps an older scope that
holds older handlers, and old renders, with their server config and thread data, stay in memory
for as long as the component is mounted. React Compiler's memoized closures do the same.

In large, long-lived components such as `ChatView` and `ChatComposer`, write handlers as plain
functions and wrap them with [`useStableCallback`](../../apps/web/src/hooks/useStableCallback.ts)
only where they leave the component: props, hook dependency arrays, and effect or memo bodies.
Calls inside the component keep the plain function, so work that resumes after an `await` still
acts on the render it started in. A function that a child calls during render, or after an
`await`, comes from a module-level factory memoized on its inputs, so its closure keeps only
those inputs.

## Thread pop-out windows

A pop-out is an empty `about:blank` window that the main page draws into with a React portal
([`ThreadPopoutHost.tsx`](../../apps/web/src/components/ThreadPopoutHost.tsx)). It is not a second
client: the chat stays in the main page's React tree, so it shares that page's connections, atoms,
drafts and pending sends, and there is nothing to keep in sync between windows. The main window
shows a placeholder for a popped-out thread, so a thread has one editor.

It is desktop only. All of the app's code runs in the main page, and Chromium stops the frames,
timers and resize observers of a page that is covered, minimized or in a background tab, which
freezes every pop-out that page draws. The desktop main process turns background throttling off
for the main window while a pop-out is open. A browser has no such switch.

The code runs in one window and the nodes live in another, so:

- The pop-out's document makes its nodes with the main document's `createElement` and similar
  methods, so nodes that React or a library makes stay instances of the main window's `Element`, and
  `instanceof` checks keep working. Markup parsed from `innerHTML` and events do not: a key pressed
  in a pop-out is a `KeyboardEvent` of that window. Key routing uses `isElementOfAnyWindow()`.
- The globals `window` and `document` are the main window's. Code a pop-out can show reads sizes,
  selection, focus and listeners from `useOwnerWindow()` or from an element's `ownerDocument`.
  A shortcut scope a pop-out registers passes its window as `view`.
- Every portal mounts in `usePortalContainer()`. The `components/ui` popups already do. A bare
  `createPortal(…, document.body)` opens in the main window.
- Toasts and the dialog hosts in the root route stay in the main window.

## React Compiler

The compiler memoizes a component or hook only when it can prove the code follows React's rules.
Anything it can't prove, such as reading a ref during render or calling `setState` from an effect,
makes it skip the whole function without a build error. Lint reports each skip as a
`react(...)` warning with the note "React Compiler skipped optimizing this component or hook".

Every file under `apps/web/src` must compile. Lint makes those rules errors there, and
`onicode/no-manual-memo` rejects `useMemo` and `useCallback`, which the compiler makes redundant;
no upstream rule bans them outright. It also rejects `"use memo"`. The compiler withholds a cache
scope when a value reaches plain function calls on both sides of a hook call. A `"use memo"`
helper forces one, but hides the ordering problem. Fix the order instead: plain uses of a value go
before the hook, or the helper is inlined. A `use*` helper that calls no hook is compiled as a
plain function and caches nothing, so a derived-value helper reads its source hook itself instead
of taking the value as an argument. `onicode/no-hookless-use-function` rejects a `use*` function
that calls no hook. Lint misses some bailouts, notably `try` with `finally` and
`throw` inside `try`, so [`reactCompilerCoverage.test.ts`](../../apps/web/src/reactCompilerCoverage.test.ts)
compiles every file and fails on any skip. Async handlers rarely need `try`: an
atom command settles into a result, so cleanup can follow the `await`. `useStableCallback` still
marks handlers that leave a large component, as described above.
