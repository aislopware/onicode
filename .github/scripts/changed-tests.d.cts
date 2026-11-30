export const READS_OUTSIDE_IMPORTS: RegExp;

export function select(input: {
  all: ReadonlyArray<string>;
  reached: ReadonlyArray<string>;
  readsOutsideImports: (file: string) => boolean;
}): Array<string> | null;
