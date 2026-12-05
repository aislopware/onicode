/**
 * Prelude functions for ops whose script signature is not one input object, keyed by the path they
 * replace. Each is a JS expression `(call) => value`, evaluated inside the prelude, where `call(op,
 * input)` sends one gate call. A shim replacing a node (`oni.fetch`) hides that node's op leaves.
 */
// A `Response`-shaped object over one gate call. Runs inside the prelude, so `g`, `parse`,
// `stringify`, `freeze` and `PromiseC` are the captured originals; the reply is
// `fetchOpRuns.ts`'s frame.
const FETCH_SHIM = `(call) => {
  const HeadersC = g.Headers, dec = new g.TextDecoder();
  const isView = ArrayBuffer.isView, ArrayBufferC = ArrayBuffer, URLC = g.URL, ParamsC = g.URLSearchParams;
  const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const base64 = (bytes) => {
    let out = "";
    for (let i = 0; i < bytes.length; i += 3) {
      const a = bytes[i], b = bytes[i + 1], c = bytes[i + 2];
      out += B64[a >> 2] + B64[((a & 3) << 4) | ((b === undefined ? 0 : b) >> 4)];
      out += b === undefined ? "=" : B64[((b & 15) << 2) | ((c === undefined ? 0 : c) >> 6)];
      out += c === undefined ? "=" : B64[c & 63];
    }
    return out;
  };
  const headerList = (h) => {
    if (h === undefined || h === null) return [];
    if (typeof HeadersC === "function" && h instanceof HeadersC) {
      const out = [];
      h.forEach((value, key) => out.push([key, value]));
      return out;
    }
    if (Array.isArray(h)) return h.map((pair) => [String(pair[0]), String(pair[1])]);
    return Object.keys(h).map((key) => [key, String(h[key])]);
  };
  return function fetch(input, init) {
    const url = typeof input === "string" ? input : typeof URLC === "function" && input instanceof URLC ? input.href : String(input);
    const options = init === undefined || init === null ? {} : init;
    const method = options.method === undefined ? "GET" : String(options.method).toUpperCase();
    const args = { url, method };
    const headers = headerList(options.headers);
    const body = options.body;
    if (body !== undefined && body !== null) {
      if (typeof body === "string") args.body = body;
      else if (body instanceof ArrayBufferC) args.bodyBase64 = base64(new Uint8Array(body));
      else if (isView(body)) args.bodyBase64 = base64(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
      else if (typeof ParamsC === "function" && body instanceof ParamsC) {
        args.body = body.toString();
        if (!headers.some((pair) => pair[0].toLowerCase() === "content-type")) {
          headers.push(["content-type", "application/x-www-form-urlencoded;charset=UTF-8"]);
        }
      } else {
        return PromiseC.reject(new TypeError("oni.fetch takes a string, bytes or URLSearchParams body."));
      }
    }
    if (headers.length > 0) args.headers = headers;
    const op = method === "GET" || method === "HEAD" ? "oni.fetch.read" : "oni.fetch.write";
    return call(op, args).then((frame) => {
      const length = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(0);
      const head = parse(dec.decode(frame.subarray(4, 4 + length)));
      const bytes = frame.slice(4 + length);
      let used = false;
      const take = () => {
        if (used) return PromiseC.reject(new TypeError("The body has already been read."));
        used = true;
        return PromiseC.resolve(bytes);
      };
      return freeze({
        ok: head.status >= 200 && head.status < 300,
        status: head.status,
        statusText: head.statusText,
        url: head.url,
        redirected: head.redirected,
        headers: new HeadersC(head.headers),
        get bodyUsed() { return used; },
        bytes: () => take(),
        arrayBuffer: () => take().then((b) => b.buffer),
        text: () => take().then((b) => dec.decode(b)),
        json: () => take().then((b) => parse(dec.decode(b))),
      });
    });
  };
}`;

export const CODE_MODE_OP_SHIMS: Readonly<Record<string, string>> = {
  "oni.exec.status": `(call) => (execId) => call("oni.exec.status", { execId })`,
  "oni.exec.wait": `(call) => (execId, options) => call("oni.exec.wait", { ...(options ?? {}), execId })`,
  "oni.exec.stop": `(call) => (execId) => call("oni.exec.stop", { execId })`,
  "oni.fetch": FETCH_SHIM,
  "oni.vars.list": `(call) => () => call("oni.vars.list", {})`,
  "oni.vars.history": `(call) => (name, options) => call("oni.vars.history", { ...(options ?? {}), name })`,
  "oni.vars.get": `(call) => (name, options) => call("oni.vars.get", { ...(options ?? {}), name })`,
  "oni.vars.delete": `(call) => (name) => call("oni.vars.delete", { name })`,
  "oni.vars.pin": `(call) => (name) => call("oni.vars.pin", { name })`,
  "oni.exec.calls": `(call) => (execId, options) => call("oni.exec.calls", { ...(options ?? {}), execId })`,
  "oni.exec.callResult": `(call) => (execId, seq) => call("oni.exec.callResult", { execId, seq })`,
};
