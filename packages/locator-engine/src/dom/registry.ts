/**
 * Element handles `<epoch>:<n>` over `WeakRef`s. The bundle is evaluated once per document, so
 * each document gets a fresh registry and epoch; a handle from another epoch, a collected
 * element, or one that is no longer `live` (disconnected, or in a frame that navigated) is stale.
 */
export interface HandleRegistry {
  readonly epoch: string;
  readonly handleOf: (element: Element) => string;
  /** The live element, or `undefined` when the handle is stale. */
  readonly resolve: (handle: string) => Element | undefined;
}

const SWEEP_EVERY = 512;

export const makeRegistry = (
  epoch: string,
  live: (element: Element) => boolean = (element) => element.isConnected,
): HandleRegistry => {
  let next = 0;
  const elements = new Map<number, WeakRef<Element>>();
  const handles = new WeakMap<Element, string>();
  const sweep = () => {
    for (const [n, ref] of elements) {
      if (ref.deref() === undefined) elements.delete(n);
    }
  };
  return {
    epoch,
    handleOf: (element) => {
      const known = handles.get(element);
      if (known !== undefined && elements.has(Number(known.slice(epoch.length + 1)))) return known;
      const n = ++next;
      if (n % SWEEP_EVERY === 0) sweep();
      const handle = `${epoch}:${n}`;
      elements.set(n, new WeakRef(element));
      handles.set(element, handle);
      return handle;
    },
    resolve: (handle) => {
      const separator = handle.lastIndexOf(":");
      if (separator < 0 || handle.slice(0, separator) !== epoch) return undefined;
      const n = Number(handle.slice(separator + 1));
      const element = elements.get(n)?.deref();
      if (element === undefined || !live(element)) return undefined;
      return element;
    },
  };
};

/** Unique per document and increasing across a tab's navigations. */
export const documentEpoch = (timeOrigin: number, random: number): string =>
  `${Math.round(timeOrigin).toString(36)}${Math.floor(random * 36 ** 4)
    .toString(36)
    .padStart(4, "0")}`;
