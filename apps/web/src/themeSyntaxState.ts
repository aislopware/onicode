import type { ThemeAppearance, ThemeDefinition, ThemeSyntax } from "@onicode/shared/themePalettes";

const themeSyntaxListeners = new Set<() => void>();
let appliedThemeSyntax: ThemeDefinition["syntax"];

export function getAppliedThemeSyntax(appearance: ThemeAppearance): ThemeSyntax | undefined {
  return appliedThemeSyntax?.[appearance];
}

export function subscribeToThemeSyntax(listener: () => void): () => void {
  themeSyntaxListeners.add(listener);
  return () => themeSyntaxListeners.delete(listener);
}

export function notifyThemeSyntaxListeners(): void {
  for (const listener of themeSyntaxListeners) listener();
}

export function setAppliedThemeSyntax(syntax: ThemeDefinition["syntax"]): void {
  if (appliedThemeSyntax === syntax) return;
  appliedThemeSyntax = syntax;
  notifyThemeSyntaxListeners();
}
