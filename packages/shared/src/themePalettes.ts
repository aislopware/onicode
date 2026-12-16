/** The one built-in look. The CLI and the theme tool switch back to it by this id. */
export const BUILT_IN_THEME_ID = "onicode";

/** Appearance keywords, so a custom theme cannot capture a stored preference. */
export const RESERVED_THEME_IDS: ReadonlySet<string> = new Set(["system", "light", "dark"]);

/** The built-in id names the standard look, so no published file can take it. */
export const UNPUBLISHABLE_THEME_IDS: ReadonlySet<string> = new Set([
  ...RESERVED_THEME_IDS,
  BUILT_IN_THEME_ID,
]);

export type ThemeAppearance = "light" | "dark";

export const THEME_COLOR_ROLES = [
  "canvas",
  "chrome",
  "toolbar",
  "toolbarForeground",
  "toolbarBorder",
  "toolbarControl",
  "toolbarControlForeground",
  "toolbarControlHover",
  "surface",
  "surfaceRaised",
  "surfaceOverlay",
  "text",
  "textMuted",
  "border",
  "input",
  "focus",
  "accent",
  "accentForeground",
  "secondary",
  "secondaryForeground",
  "muted",
  "mutedForeground",
  "placeholder",
  "secondaryLabel",
  "iconMuted",
  "error",
  "errorForeground",
  "errorSurface",
  "warning",
  "warningForeground",
  "warningSurface",
  "update",
  "updateForeground",
  "updateSurface",
  "accentSurface",
  "accentSurfaceForeground",
  "messageSurface",
  "messageForeground",
  "messageAction",
  "messageActionForeground",
  "messageActionHover",
  "codeBackground",
  "codeForeground",
  "searchMatchBackground",
  "searchMatchForeground",
  "searchMatchActiveBackground",
  "searchMatchActiveForeground",
  "sidebar",
  "sidebarForeground",
  "sidebarMutedForeground",
  "sidebarControlSurface",
  "sidebarRowHover",
  "sidebarRowActive",
  "sidebarRowSelected",
  "sidebarBorder",
  "terminalBackground",
  "terminalForeground",
  "terminalCursor",
  "terminalSelection",
  "terminalScrollbar",
  "terminalScrollbarHover",
] as const;

export type ThemeColorRole = (typeof THEME_COLOR_ROLES)[number];
export type ThemeColors = Readonly<Record<ThemeColorRole, string>>;
export type ThemeVariants = Readonly<Partial<Record<ThemeAppearance, ThemeColors>>>;
/** Code colors by Highlights token type, such as `keyword`; `foreground` is unscoped code. */
export type ThemeSyntax = Readonly<
  Record<
    string,
    Readonly<{ color?: string; font_style?: "italic" | "normal"; font_weight?: 400 | 700 }>
  >
>;
export type ThemeDefinition = Readonly<{
  id: string;
  label: string;
  appearance: ThemeAppearance;
  colors: ThemeColors;
  variants?: ThemeVariants;
  syntax?: Readonly<Partial<Record<ThemeAppearance, ThemeSyntax>>>;
  collection?: Readonly<{ id: string; label: string }>;
  managed?: boolean;
  /** Custom styles for the desktop app. */
  css?: string;
}>;

export const ONICODE_CODE_LIGHT_THEME_COLORS: ThemeColors = {
  searchMatchBackground: "#ffde8b",
  searchMatchForeground: "#21180a",
  searchMatchActiveBackground: "#eea52b",
  searchMatchActiveForeground: "#21180a",
  canvas: "#fcfcfc",
  chrome: "#fcfcfc",
  toolbar: "#fcfcfc",
  toolbarForeground: "#27272a",
  toolbarBorder: "#e4e4e7",
  toolbarControl: "#ffffff",
  toolbarControlForeground: "#27272a",
  toolbarControlHover: "#f4f4f5",
  surface: "#ffffff",
  surfaceRaised: "#fcfcfc",
  surfaceOverlay: "#ffffff",
  text: "#27272a",
  textMuted: "#71717b",
  border: "#e4e4e7",
  input: "#d4d4d8",
  focus: "#1b4ed8",
  accent: "#1b4ed8",
  accentForeground: "#ffffff",
  secondary: "#fafafa",
  secondaryForeground: "#27272a",
  muted: "#fafafa",
  mutedForeground: "#71717b",
  placeholder: "#71717b",
  secondaryLabel: "#71717b",
  iconMuted: "#71717b",
  error: "#fb2c36",
  errorForeground: "#c10007",
  errorSurface: "#fcebec",
  warning: "#fe9a00",
  warningForeground: "#bb4d00",
  warningSurface: "#fcf4e8",
  update: "#1b4ed8",
  updateForeground: "#1b4ed8",
  updateSurface: "#e0e6f7",
  accentSurface: "#f4f4f5",
  accentSurfaceForeground: "#18181b",
  messageSurface: "#f4f4f5",
  messageForeground: "#27272a",
  messageAction: "#1b4ed8",
  messageActionForeground: "#ffffff",
  messageActionHover: "#3160db",
  codeBackground: "#ffffff",
  codeForeground: "#27272a",
  sidebar: "#fafafa",
  sidebarForeground: "#27272a",
  sidebarMutedForeground: "#71717b",
  sidebarControlSurface: "#f4f4f5",
  sidebarRowHover: "#fcfcfc",
  sidebarRowActive: "#ffffff",
  sidebarRowSelected: "#ffffff",
  sidebarBorder: "#e4e4e7",
  terminalBackground: "#fcfcfc",
  terminalForeground: "#27272a",
  terminalCursor: "#26384e",
  terminalSelection: "#d0d6dd",
  terminalScrollbar: "#d6d6d6",
  terminalScrollbarHover: "#bdbdbd",
};

export const ONICODE_CODE_DARK_THEME_COLORS: ThemeColors = {
  searchMatchBackground: "#8c6c1f",
  searchMatchForeground: "#f5f5f5",
  searchMatchActiveBackground: "#eea52b",
  searchMatchActiveForeground: "#21180a",
  canvas: "#0a0a0a",
  chrome: "#0a0a0a",
  toolbar: "#0a0a0a",
  toolbarForeground: "#f5f5f5",
  toolbarBorder: "#191919",
  toolbarControl: "#111111",
  toolbarControlForeground: "#f5f5f5",
  toolbarControlHover: "#141414",
  surface: "#111111",
  surfaceRaised: "#111111",
  surfaceOverlay: "#111111",
  text: "#f5f5f5",
  textMuted: "#818181",
  border: "#191919",
  input: "#1e1e1e",
  focus: "#346bf1",
  accent: "#346bf1",
  accentForeground: "#ffffff",
  secondary: "#111111",
  secondaryForeground: "#f5f5f5",
  muted: "#111111",
  mutedForeground: "#818181",
  placeholder: "#818181",
  secondaryLabel: "#818181",
  iconMuted: "#818181",
  error: "#fb414a",
  errorForeground: "#ff6467",
  errorSurface: "#301214",
  warning: "#fe9a00",
  warningForeground: "#ffb900",
  warningSurface: "#312108",
  update: "#346bf1",
  updateForeground: "#51a2ff",
  updateSurface: "#121b34",
  accentSurface: "#141414",
  accentSurfaceForeground: "#f5f5f5",
  messageSurface: "#141414",
  messageForeground: "#f5f5f5",
  messageAction: "#346bf1",
  messageActionForeground: "#ffffff",
  messageActionHover: "#3061d9",
  codeBackground: "#111111",
  codeForeground: "#f5f5f5",
  sidebar: "#000000",
  sidebarForeground: "#f1f3f7",
  sidebarMutedForeground: "#a3a3a3",
  sidebarControlSurface: "#0a0a0a",
  sidebarRowHover: "#131313",
  sidebarRowActive: "#1a1b1b",
  sidebarRowSelected: "#111111",
  sidebarBorder: "#141414",
  terminalBackground: "#0a0a0a",
  terminalForeground: "#f5f5f5",
  terminalCursor: "#b4cbff",
  terminalSelection: "#343a47",
  terminalScrollbar: "#222222",
  terminalScrollbarHover: "#363636",
};

const THEME_COLOR_ROLE_SET: ReadonlySet<string> = new Set(THEME_COLOR_ROLES);
const SHORT_OR_FULL_HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const HEX_ALPHA_RE = /^#([0-9a-fA-F]{6})([0-9a-fA-F]{2})$/;
const RGB_OR_RGBA_RE =
  /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+)(%?))?\s*\)$/i;
const OKLCH_COLOR_RE =
  /^oklch\(\s*([\d.]+)(%?)\s+([\d.]+)\s+(-?[\d.]+)(?:deg)?(?:\s*\/\s*([\d.]+)(%?))?\s*\)$/i;

export interface ResolvableEnvironmentTheme {
  readonly appearance: ThemeAppearance;
  readonly canvas?: string | undefined;
  readonly accent?: string | undefined;
  readonly colors?: Readonly<Record<string, string>> | undefined;
  readonly variants?:
    | Readonly<{
        readonly light?: Readonly<Record<string, string>> | undefined;
        readonly dark?: Readonly<Record<string, string>> | undefined;
      }>
    | undefined;
}

function linearChannelToSrgbByte(value: number): number {
  const converted = value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055;
  return Math.round(Math.min(1, Math.max(0, converted)) * 255);
}

function oklabToSrgbChannels(
  lightness: number,
  a: number,
  b: number,
): readonly [number, number, number] {
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const red = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const green = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const blue = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  return [
    linearChannelToSrgbByte(red),
    linearChannelToSrgbByte(green),
    linearChannelToSrgbByte(blue),
  ] as const;
}

function normalizeThemeHex(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (SHORT_OR_FULL_HEX_RE.test(trimmed)) {
    if (trimmed.length === 4) {
      const r = trimmed[1]!;
      const g = trimmed[2]!;
      const b = trimmed[3]!;
      return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
    }
    return trimmed.toLowerCase();
  }
  const oklch = OKLCH_COLOR_RE.exec(trimmed);
  if (oklch) {
    const rawL = Number(oklch[1]);
    const lightness = oklch[2] === "%" ? rawL / 100 : rawL;
    const chroma = Number(oklch[3]);
    const hue = (Number(oklch[4]) * Math.PI) / 180;
    const [r, g, b] = oklabToSrgbChannels(
      lightness,
      chroma * Math.cos(hue),
      chroma * Math.sin(hue),
    );
    return rgbTupleToHex(r, g, b);
  }
  return null;
}

/**
 * Normalizes any desktop/server theme token (`#RGB`, `#RRGGBB`, `#RRGGBBAA`, `rgb(...)`,
 * `rgba(...)`, `oklch(...)`) into a React-Native-safe `#rrggbb` or `rgba(r, g, b, a)` string.
 */
function normalizeThemeColorToken(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (SHORT_OR_FULL_HEX_RE.test(trimmed)) {
    return normalizeThemeHex(trimmed);
  }
  const hexAlpha = HEX_ALPHA_RE.exec(trimmed);
  if (hexAlpha) {
    const rgb = hexToRgbTuple(`#${hexAlpha[1]!}`);
    const alpha = Number((Number.parseInt(hexAlpha[2]!, 16) / 255).toFixed(4));
    return alpha >= 1
      ? `#${hexAlpha[1]!.toLowerCase()}`
      : `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
  }
  const rgba = RGB_OR_RGBA_RE.exec(trimmed);
  if (rgba) {
    const r = Math.max(0, Math.min(255, Math.round(Number(rgba[1]))));
    const g = Math.max(0, Math.min(255, Math.round(Number(rgba[2]))));
    const b = Math.max(0, Math.min(255, Math.round(Number(rgba[3]))));
    const alpha =
      rgba[4] === undefined
        ? 1
        : Math.max(0, Math.min(1, rgba[5] === "%" ? Number(rgba[4]) / 100 : Number(rgba[4])));
    return alpha >= 1
      ? rgbTupleToHex(r, g, b)
      : `rgba(${r}, ${g}, ${b}, ${Number(alpha.toFixed(4))})`;
  }
  const oklch = OKLCH_COLOR_RE.exec(trimmed);
  if (oklch) {
    const rawL = Number(oklch[1]);
    const lightness = oklch[2] === "%" ? rawL / 100 : rawL;
    const chroma = Number(oklch[3]);
    const hue = (Number(oklch[4]) * Math.PI) / 180;
    const alpha =
      oklch[5] === undefined
        ? 1
        : Math.max(0, Math.min(1, oklch[6] === "%" ? Number(oklch[5]) / 100 : Number(oklch[5])));
    const [r, g, b] = oklabToSrgbChannels(
      lightness,
      chroma * Math.cos(hue),
      chroma * Math.sin(hue),
    );
    return alpha >= 1
      ? rgbTupleToHex(r, g, b)
      : `rgba(${r}, ${g}, ${b}, ${Number(alpha.toFixed(4))})`;
  }
  return null;
}

function hexToRgbTuple(hex: string): readonly [number, number, number] {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255] as const;
}

function rgbTupleToHex(r: number, g: number, b: number): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  return `#${clamp(r).toString(16).padStart(2, "0")}${clamp(g).toString(16).padStart(2, "0")}${clamp(b).toString(16).padStart(2, "0")}`;
}

function mixThemeHex(baseHex: string, targetHex: string, weight: number): string {
  const [br, bg, bb] = hexToRgbTuple(baseHex);
  const [tr, tg, tb] = hexToRgbTuple(targetHex);
  return rgbTupleToHex(br + (tr - br) * weight, bg + (tg - bg) * weight, bb + (tb - bb) * weight);
}

function relativeLuminanceHex(hex: string): number {
  const [r, g, b] = hexToRgbTuple(hex).map((channel) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function readableForegroundHex(bgHex: string): string {
  return relativeLuminanceHex(bgHex) < 0.179 ? "#ffffff" : "#18181b";
}

function seededEnvironmentPalette(
  appearance: ThemeAppearance,
  canvasHex: string,
  accentHex: string,
): ThemeColors {
  const defaults =
    appearance === "dark" ? ONICODE_CODE_DARK_THEME_COLORS : ONICODE_CODE_LIGHT_THEME_COLORS;
  const dark = relativeLuminanceHex(canvasHex) < 0.179;
  const toward = dark ? "#ffffff" : "#000000";
  const textHex = dark ? "#f5f5f5" : "#1c1c1e";
  const mutedTextHex = mixThemeHex(textHex, canvasHex, dark ? 0.42 : 0.38);
  const surfaceHex = mixThemeHex(canvasHex, toward, dark ? 0.04 : 0.02);
  const raisedHex = mixThemeHex(canvasHex, toward, dark ? 0.08 : 0.04);
  const overlayHex = mixThemeHex(canvasHex, toward, dark ? 0.11 : 0.06);
  const borderHex = mixThemeHex(canvasHex, toward, dark ? 0.14 : 0.12);
  const accentFg = readableForegroundHex(accentHex);
  const accentSurfaceHex = mixThemeHex(canvasHex, accentHex, dark ? 0.18 : 0.12);
  const accentSurfaceFg = readableForegroundHex(accentSurfaceHex);
  return {
    ...defaults,
    canvas: canvasHex,
    chrome: canvasHex,
    toolbar: canvasHex,
    toolbarForeground: textHex,
    toolbarBorder: borderHex,
    toolbarControl: surfaceHex,
    toolbarControlForeground: textHex,
    toolbarControlHover: raisedHex,
    surface: surfaceHex,
    surfaceRaised: raisedHex,
    surfaceOverlay: overlayHex,
    text: textHex,
    textMuted: mutedTextHex,
    border: borderHex,
    input: mixThemeHex(canvasHex, toward, dark ? 0.18 : 0.16),
    focus: accentHex,
    accent: accentHex,
    accentForeground: accentFg,
    secondary: surfaceHex,
    secondaryForeground: textHex,
    muted: surfaceHex,
    mutedForeground: mutedTextHex,
    placeholder: mutedTextHex,
    secondaryLabel: mutedTextHex,
    iconMuted: mutedTextHex,
    update: accentHex,
    updateForeground: accentHex,
    updateSurface: accentSurfaceHex,
    accentSurface: accentSurfaceHex,
    accentSurfaceForeground: accentSurfaceFg,
    messageSurface: raisedHex,
    messageForeground: textHex,
    messageAction: accentHex,
    messageActionForeground: accentFg,
    messageActionHover: mixThemeHex(accentHex, toward, 0.1),
    codeBackground: surfaceHex,
    codeForeground: textHex,
    sidebar: mixThemeHex(canvasHex, dark ? "#000000" : "#ffffff", dark ? 0.12 : 0.04),
    sidebarForeground: textHex,
    sidebarMutedForeground: mutedTextHex,
    sidebarControlSurface: surfaceHex,
    sidebarRowHover: raisedHex,
    sidebarRowActive: overlayHex,
    sidebarRowSelected: raisedHex,
    sidebarBorder: borderHex,
    terminalBackground: canvasHex,
    terminalForeground: textHex,
  };
}

/**
 * Resolves a complete `ThemeColors` token set for a synced `EnvironmentTheme` in a target
 * appearance (`light` or `dark`). Pure & DOM-free so mobile and desktop resolve palettes identically.
 */
export function resolveEnvironmentThemeColors(
  theme: ResolvableEnvironmentTheme,
  appearance: ThemeAppearance,
): ThemeColors {
  const defaults =
    appearance === "dark" ? ONICODE_CODE_DARK_THEME_COLORS : ONICODE_CODE_LIGHT_THEME_COLORS;
  const rawOverrides =
    appearance === theme.appearance ? theme.colors : theme.variants?.[appearance];
  const canvasHex = appearance === theme.appearance ? normalizeThemeHex(theme.canvas) : null;
  const accentHex = appearance === theme.appearance ? normalizeThemeHex(theme.accent) : null;
  const base =
    canvasHex !== null && accentHex !== null
      ? seededEnvironmentPalette(appearance, canvasHex, accentHex)
      : defaults;
  if (rawOverrides === undefined) return base;
  const overrides: Partial<Record<ThemeColorRole, string>> = {};
  for (const [role, value] of Object.entries(rawOverrides)) {
    if (!THEME_COLOR_ROLE_SET.has(role)) continue;
    const normalized = normalizeThemeColorToken(value);
    if (normalized !== null) {
      overrides[role as ThemeColorRole] = normalized;
    }
  }
  return { ...base, ...overrides };
}
