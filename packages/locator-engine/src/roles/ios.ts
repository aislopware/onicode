// Ported from @e2e-dev/mobile 0.13.1 dist/nodes.js (Apache-2.0); see NOTICE.
import type { AriaRole } from "../expression.ts";

/**
 * XCTest element types, in kebab case, onto ARIA roles. `""` is deliberately no role: static text is
 * found through `getByText`.
 */
export const IOS_ROLES: Readonly<Record<string, AriaRole | "">> = {
  button: "button",
  link: "link",
  "text-field": "textbox",
  textfield: "textbox",
  "search-field": "textbox",
  "text-view": "textbox",
  "edit-text": "textbox",
  "secure-text-field": "textbox",
  securetextfield: "textbox",
  switch: "switch",
  toggle: "switch",
  checkbox: "checkbox",
  "check-box": "checkbox",
  slider: "slider",
  image: "img",
  "image-view": "img",
  "static-text": "",
  text: "",
  cell: "listitem",
  "list-item": "listitem",
  "table-cell": "listitem",
  "collection-cell": "listitem",
  tab: "tab",
  "tab-bar-item": "tab",
  "tab-bar-button": "tab",
  "tab-bar": "tablist",
  "tab-group": "tablist",
  "segmented-control": "tablist",
  menu: "menu",
  "menu-bar": "menubar",
  "menu-item": "menuitem",
  "menu-bar-item": "menuitem",
  "menu-button": "menuitem",
  toolbar: "toolbar",
  "radio-group": "radiogroup",
  "radio-button": "radio",
  stepper: "spinbutton",
  "table-row": "row",
  alert: "alert",
  dialog: "dialog",
  sheet: "dialog",
  "action-sheet": "dialog",
  heading: "heading",
  header: "heading",
  "navigation-bar": "navigation",
  "activity-indicator": "status",
  "progress-indicator": "progressbar",
};

/** XCTest reports a tab bar's or segmented control's items as plain buttons. */
export const IOS_TAB_CONTAINERS: ReadonlySet<string> = new Set(["tab-bar", "segmented-control"]);
