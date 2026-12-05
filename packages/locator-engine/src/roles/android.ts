// Ported from @e2e-dev/mobile 0.13.1 dist/nodes.js (Apache-2.0); see NOTICE.
import type { AriaRole } from "../expression.ts";

/**
 * Android view classes, by simple name in kebab case, onto ARIA roles. An Android `TextView` is
 * static text (`""`, found through `getByText`) where an iOS `TextView` is an editor.
 */
export const ANDROID_ROLES: Readonly<Record<string, AriaRole | "">> = {
  "text-view": "",
  "edit-text": "textbox",
  "auto-complete-text-view": "textbox",
  "text-input-edit-text": "textbox",
  "search-view": "textbox",
  button: "button",
  "image-button": "button",
  "material-button": "button",
  "image-view": "img",
  switch: "switch",
  "switch-compat": "switch",
  "switch-material": "switch",
  "toggle-button": "switch",
  "check-box": "checkbox",
  "material-check-box": "checkbox",
  "radio-button": "radio",
  "seek-bar": "slider",
  slider: "slider",
  spinner: "combobox",
  "progress-bar": "progressbar",
  "radio-group": "radiogroup",
  "number-picker": "spinbutton",
  toolbar: "toolbar",
  "tab-layout": "tablist",
  "tab-widget": "tablist",
  "bottom-navigation-view": "tablist",
  "tab-layout$tab-view": "tab",
  "bottom-navigation-item-view": "tab",
  "web-view": "document",
  "recycler-view": "list",
  "list-view": "list",
  "abs-list-view": "list",
  "grid-view": "list",
  "scroll-view": "group",
  "view-group": "group",
  view: "group",
  "compose-view": "group",
  "view-factory-holder": "group",
  "card-view": "group",
};

/** A resource id without its package, so `com.app:id/login` matches `getByTestId("login")`. */
export const androidTestId = (identifier: string): string => identifier.replace(/^[\w.]+:id\//, "");
