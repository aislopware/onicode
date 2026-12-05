import type { AriaRole } from "../expression.ts";
import type { DesktopRoleTable } from "./desktop.ts";

const ROLES: Readonly<Record<string, AriaRole | "">> = {
  AXButton: "button",
  AXMenuButton: "button",
  AXDisclosureTriangle: "button",
  AXColorWell: "button",
  AXLink: "link",
  AXTextField: "textbox",
  AXTextArea: "textbox",
  AXSecureTextField: "textbox",
  AXDateField: "textbox",
  AXSearchField: "searchbox",
  AXComboBox: "combobox",
  AXPopUpButton: "combobox",
  AXCheckBox: "checkbox",
  AXRadioButton: "radio",
  AXRadioGroup: "radiogroup",
  AXSlider: "slider",
  AXIncrementor: "spinbutton",
  AXStepper: "spinbutton",
  AXProgressIndicator: "progressbar",
  AXBusyIndicator: "progressbar",
  AXLevelIndicator: "meter",
  AXImage: "img",
  AXHeading: "heading",
  AXMenuBar: "menubar",
  AXMenu: "menu",
  AXMenuBarItem: "menuitem",
  AXMenuItem: "menuitem",
  AXTabGroup: "tablist",
  AXList: "list",
  AXTable: "table",
  AXRow: "row",
  AXCell: "cell",
  AXColumn: "",
  AXOutline: "tree",
  AXToolbar: "toolbar",
  AXHelpTag: "tooltip",
  AXSheet: "dialog",
  AXDialog: "dialog",
  AXWebArea: "document",
  AXScrollBar: "scrollbar",
  AXSplitter: "separator",
  AXGroup: "group",
  AXScrollArea: "group",
  AXSplitGroup: "group",
  AXBrowser: "group",
  AXLayoutArea: "group",
  AXWindow: "",
  AXApplication: "",
  AXStaticText: "",
};

const SUBROLES: Readonly<Record<string, AriaRole>> = {
  AXCloseButton: "button",
  AXMinimizeButton: "button",
  AXFullScreenButton: "button",
  AXSearchField: "searchbox",
  AXTabButton: "tab",
  AXSwitch: "switch",
  AXDialog: "dialog",
  AXSystemDialog: "dialog",
};

/** Window buttons carry no label. */
const SUBROLE_NAMES: Readonly<Record<string, string>> = {
  AXCloseButton: "Close",
  AXMinimizeButton: "Minimize",
  AXFullScreenButton: "Full Screen",
};

export const MACOS_ROLES: DesktopRoleTable = {
  final: true,
  windowRoles: new Set(["AXWindow", "AXSheet"]),
  menuBarRoles: new Set(["AXMenuBar"]),
  scrollRoles: new Set(["AXScrollArea"]),
  roleOf: (raw, context) => {
    const bySubrole = raw.subrole === undefined ? undefined : SUBROLES[raw.subrole];
    if (bySubrole !== undefined) return bySubrole;
    if (raw.role === "AXRow" && context.parentRole === "AXOutline") return "treeitem";
    const role = ROLES[raw.role];
    if (context.parentRole === "AXList" && (role === undefined || role === "group"))
      return "listitem";
    return role;
  },
  nameOf: (raw) => (raw.subrole === undefined ? undefined : SUBROLE_NAMES[raw.subrole]),
};
