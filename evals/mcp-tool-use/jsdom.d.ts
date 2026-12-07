// The part of jsdom the simulated browser uses. @types/jsdom pulls the DOM lib into every eval,
// where its globals (`Option`, `Node`) shadow the eval code's own names.
declare module "jsdom" {
  export class VirtualConsole {
    on(event: string, listener: (...args: ReadonlyArray<unknown>) => void): this;
  }
  export class JSDOM {
    constructor(
      html?: string,
      options?: {
        readonly url?: string;
        readonly runScripts?: "outside-only" | "dangerously";
        readonly virtualConsole?: VirtualConsole;
      },
    );
    readonly window: {
      eval(code: string): unknown;
      close(): void;
      readonly HTMLElement: { readonly prototype: object };
    };
  }
}
