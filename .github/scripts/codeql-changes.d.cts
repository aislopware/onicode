export const ALL_LANGUAGES: ReadonlyArray<string>;

export function affectsJavaScript(file: string): boolean;

export function affectsActions(file: string): boolean;

export function decide(
  files: ReadonlyArray<string> | null,
  options?: { readonly eventName?: string },
): {
  readonly languages: Array<string>;
  readonly hasLanguages: boolean;
};
