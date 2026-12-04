/// <reference lib="dom" />
import { expect } from "e2e";
import { strToU8, zipSync } from "fflate";

import { test, WEB } from "./onicode.ts";

function documentWithContents() {
  const opening =
    '<w:p><w:hyperlink w:anchor="appendix"><w:r><w:t>Appendix</w:t></w:r></w:hyperlink></w:p>';
  const chapters = Array.from(
    { length: 19 },
    (_, i) =>
      `<w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:t>Chapter ${i + 1}</w:t></w:r></w:p>` +
      "<w:p><w:r><w:t>Chapter text</w:t></w:r></w:p>".repeat(19),
  ).join("");
  const appendix =
    '<w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:bookmarkStart w:id="1" w:name="appendix"/><w:r><w:t>Appendix details</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p>';
  return zipSync({
    "[Content_Types].xml": strToU8(
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    ),
    "_rels/.rels": strToU8(
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    ),
    "word/document.xml": strToU8(
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${opening}${chapters}${appendix}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`,
    ),
  });
}

test(
  "A DOCX contents link chosen before layout finishes jumps to the appendix",
  WEB,
  async ({ onicode, app, browser, screen }) => {
    await onicode.project("demo", { "guide.docx": documentWithContents() });
    await onicode.open();
    await screen.getByRole("button", "New thread in demo", { exact: true }).tap();
    await browser.evaluate(() => {
      const postMessage = Worker.prototype.postMessage;
      const restore = () => {
        if (Worker.prototype.postMessage !== postMessage) {
          Worker.prototype.postMessage = postMessage;
        }
      };
      document.addEventListener(
        "cleanup-docx-layout-hook",
        () => {
          restore();
          document.dispatchEvent(new Event("resume-docx-layout"));
          delete document.documentElement.dataset.docxLayoutHeld;
        },
        { once: true },
      );
      Worker.prototype.postMessage = function (
        this: Worker,
        request: { method?: string },
        options?: Transferable[] | StructuredSerializeOptions,
      ) {
        // Keep the worker's real provisional layout until the reader follows the link.
        if (request.method === "layout") {
          restore();
          document.addEventListener(
            "resume-docx-layout",
            () => Reflect.apply(postMessage, this, [request, options]),
            { once: true },
          );
          document.documentElement.dataset.docxLayoutHeld = "true";
          return;
        }
        Reflect.apply(postMessage, this, [request, options]);
      };
      return null;
    });

    try {
      await browser.keyboard.press("ControlOrMeta+p");
      await screen.getByPlaceholder("Search files…").fill("guide.docx");
      await screen.getByRole("option", "guide.docx", { exact: false }).tap();
      await browser.locator('html[data-docx-layout-held="true"]').waitFor({
        state: "attached",
        timeout: 40_000,
      });
      await screen.getByRole("link", "Appendix", { exact: true }).tap();
      await browser.evaluate(() => {
        document.dispatchEvent(new Event("resume-docx-layout"));
        return null;
      });
      await browser.locator('[aria-label="Page 21"]').waitFor({ state: "attached" });

      try {
        await expect
          .poll(() =>
            browser.evaluate(() => {
              const page = document
                .querySelector('[aria-label="Page 21"]')
                ?.getBoundingClientRect();
              const viewport = document
                .querySelector("[data-office-pages]")
                ?.getBoundingClientRect();
              return (
                !!page && !!viewport && page.top < viewport.bottom && page.bottom > viewport.top
              );
            }),
          )
          .toBe(true);
      } finally {
        await app.screenshot("position-after-following-the-contents-link");
      }
    } finally {
      await browser.evaluate(() => {
        document.dispatchEvent(new Event("cleanup-docx-layout-hook"));
        delete document.documentElement.dataset.docxLayoutHeld;
        return null;
      });
    }
  },
);
