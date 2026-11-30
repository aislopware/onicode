import { expect, it, vi } from "vite-plus/test";
import { preserveReadingPosition } from "./preserveReadingPosition";

const nextEvent = (target: EventTarget, type: string) =>
  new Promise<void>((resolve) => target.addEventListener(type, () => resolve(), { once: true }));

it("keeps the caret line when an editor that became editable after mounting narrows", async () => {
  const editor = document.createElement("div");
  editor.style.cssText = "width:360px;height:200px;overflow-y:auto;font:16px/20px sans-serif";
  editor.textContent = Array.from(
    { length: 200 },
    (_, index) => `Sentence ${index + 1} keeps wrapping while the side panel changes width.`,
  ).join(" ");
  document.body.append(editor);
  using _editor = { [Symbol.dispose]: () => editor.remove() };
  using _preserve = { [Symbol.dispose]: preserveReadingPosition(editor) };

  editor.contentEditable = "true";
  editor.focus();
  const scrollTo = async (top: number) => {
    const scrolled = nextEvent(editor, "scroll");
    editor.scrollTop = top;
    await scrolled;
  };
  // The second scroll comes after the first frame's resize observation, so only the caret's own move
  // can capture it below.
  await scrollTo(600);
  await scrollTo(620);

  const box = editor.getBoundingClientRect();
  const point = document.caretPositionFromPoint(box.left + box.width / 2, box.top + 150)!;
  const moved = nextEvent(document, "selectionchange");
  document.getSelection()!.collapse(point.offsetNode, point.offset);
  await moved;
  const caretTop = () => {
    const range = document.createRange();
    range.setStart(point.offsetNode, point.offset);
    return range.getBoundingClientRect().top - editor.getBoundingClientRect().top;
  };
  const before = caretTop();

  editor.style.width = "240px";
  await vi.waitFor(() => expect(Math.abs(caretTop() - before)).toBeLessThan(2));
});

it("keeps the reader's line through a resize that lands before the first layout report", async () => {
  const scroller = document.createElement("div");
  scroller.style.cssText = "width: 600px; height: 300px; overflow-y: auto; font: 16px/20px serif;";
  // The marker fits one line at both widths, so whichever caret the probe picks shares its top.
  scroller.innerHTML = Array.from({ length: 30 }, (_, index) =>
    index === 15
      ? "<p>Marker line.</p>"
      : `<p>${"Filler words that wrap across several lines. ".repeat(8)}</p>`,
  ).join("");
  document.body.append(scroller);
  using _scroller = { [Symbol.dispose]: () => scroller.remove() };
  const markerText = [...scroller.querySelectorAll("p")][15]!.firstChild!;
  const markerTop = () => {
    const range = document.createRange();
    range.setStart(markerText, 0);
    range.collapse(true);
    return range.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  };

  using _preserve = { [Symbol.dispose]: preserveReadingPosition(scroller) };
  scroller.scrollTop += markerTop() - 24;
  scroller.dispatchEvent(new Event("scroll"));
  const before = markerTop();
  scroller.style.width = "300px";

  await vi.waitFor(() => expect(Math.abs(markerTop() - before)).toBeLessThan(2));
});

it.each(["input", "textarea"])(
  "anchors on text below a <%s> under the probe point",
  async (tag) => {
    const scroller = document.createElement("div");
    scroller.style.cssText =
      "width: 400px; height: 200px; overflow-y: auto; overflow-anchor: none; font: 16px/20px serif;";
    scroller.innerHTML = `<p style="margin: 0">${"Filler words that wrap across several lines. ".repeat(12)}</p><${tag} style="display: block; width: 350px; height: 40px; margin: 0; box-sizing: border-box"></${tag}><p style="margin: 0">Below the field.</p><div style="height: 400px"></div>`;
    document.body.append(scroller);
    using _scroller = { [Symbol.dispose]: () => scroller.remove() };
    const field = scroller.querySelector<HTMLInputElement | HTMLTextAreaElement>(tag)!;
    field.value = "hello world from inside a text field";
    const belowText = scroller.querySelectorAll("p")[1]!.firstChild!;
    const belowTop = () => {
      const range = document.createRange();
      range.setStart(belowText, 0);
      range.collapse(true);
      return range.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    };
    const errors: unknown[] = [];
    const onError = (event: ErrorEvent) => {
      errors.push(event.error);
      event.preventDefault();
    };
    window.addEventListener("error", onError);
    using _onError = { [Symbol.dispose]: () => window.removeEventListener("error", onError) };

    using _preserve = { [Symbol.dispose]: preserveReadingPosition(scroller) };
    scroller.scrollTop = field.offsetTop - scroller.offsetTop;
    scroller.dispatchEvent(new Event("scroll"));
    expect(errors).toEqual([]);
    const before = belowTop();
    scroller.style.width = "300px";
    // Created after the helper's observer, so this delivery runs after its synchronous restore.
    await new Promise<void>((resolve) => {
      const observer = new ResizeObserver(() => {
        observer.disconnect();
        resolve();
      });
      observer.observe(scroller);
    });

    expect(scroller.clientWidth).toBeLessThan(400);
    expect(Math.abs(belowTop() - before)).toBeLessThan(2);
    expect(errors).toEqual([]);
  },
);
