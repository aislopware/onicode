import { describe, expect, it } from "vite-plus/test";

import { zipEntries, zipFixture } from "../../../test/zip";

import { boundedArchive, prepareOffice } from "./officeArchive";

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const V = 'xmlns:v="urn:schemas-microsoft-com:vml"';
const R = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const relationship = (type: string, target: string) =>
  `<Relationship Id="${type}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`;
const paragraph = (text: string, properties = "") =>
  `<w:p>${properties}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;

function wordFile(
  body: string,
  parts: Partial<Record<"styles" | "numbering" | "header" | "footer" | "footnotes", string>> = {},
  section = "",
  extraRels = "",
  files: Record<string, string> = {},
) {
  return zipFixture({
    "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="svg" ContentType="image/svg+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    "_rels/.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationship("officeDocument", "word/document.xml")}</Relationships>`,
    "word/_rels/document.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${Object.keys(
      parts,
    )
      .map((part) => relationship(part, `${part}.xml`))
      .join("")}${extraRels}</Relationships>`,
    ...Object.fromEntries(Object.entries(parts).map(([part, xml]) => [`word/${part}.xml`, xml])),
    ...files,
    "word/document.xml": `<w:document ${W} ${V} ${R}><w:body>${body}<w:sectPr>${section}<w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>`,
  }).buffer;
}

async function prepared(bytes: ArrayBuffer) {
  const result = await prepareOffice(bytes, "docx");
  const zip = zipEntries(result.bytes);
  return { truncated: result.truncated, part: zip.text };
}

// regression: the budgets sized for a main-thread renderer cut ordinary documents short.
describe("Word preview limits", () => {
  it("keeps the list and style definitions of a long document", async () => {
    const levels = Array.from(
      { length: 9 },
      (_, level) =>
        `<w:lvl w:ilvl="${level}"><w:numFmt w:val="decimal"/><w:lvlText w:val="%${level + 1}."/></w:lvl>`,
    ).join("");
    const numbering = `<w:numbering ${W}>${Array.from({ length: 60 }, (_, list) => `<w:abstractNum w:abstractNumId="${list}">${levels}</w:abstractNum>`).join("")}${Array.from({ length: 60 }, (_, list) => `<w:num w:numId="${list + 1}"><w:abstractNumId w:val="${list}"/></w:num>`).join("")}</w:numbering>`;
    const styles = `<w:styles ${W}>${Array.from(
      { length: 1_500 },
      (_, style) =>
        `<w:style w:type="paragraph" w:styleId="S${style}">${style % 10 ? `<w:basedOn w:val="S${style - 1}"/>` : ""}<w:pPr><w:spacing w:after="${style}"/></w:pPr><w:rPr><w:sz w:val="22"/></w:rPr></w:style>`,
    ).join("")}</w:styles>`;
    const result = await prepared(
      wordFile(
        Array.from({ length: 6_000 }, (_, index) =>
          paragraph(
            `Item ${index}`,
            `<w:pPr><w:pStyle w:val="S${index % 1_500}"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="${(index % 60) + 1}"/></w:numPr></w:pPr>`,
          ),
        ).join(""),
        { styles, numbering },
      ),
    );
    expect(result.truncated).toBe(false);
    expect(result.part("word/numbering.xml")).toBe(numbering);
    expect(result.part("word/styles.xml")).toBe(styles);
    expect(result.part("word/document.xml")).toContain("Item 5999");
  });

  const text = "x".repeat(140_000);
  it.each([
    ["on its own", `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`],
    [
      "after an empty paragraph in a text box",
      `<w:p><w:r><w:pict><v:shape><v:textbox><w:txbxContent><w:p/></w:txbxContent></v:textbox></v:shape></w:pict></w:r><w:r><w:t>${text}</w:t></w:r></w:p>`,
    ],
    ["written as CDATA", `<w:p><w:r><w:t><![CDATA[${text}]]></w:t></w:r></w:p>`],
  ])("stops before a paragraph too long to lay out %s", async (_, long) => {
    const result = await prepared(wordFile(paragraph("Kept") + long + paragraph("Not reached")));
    expect(result.truncated).toBe(true);
    const document = result.part("word/document.xml");
    expect(document).toContain("Kept");
    expect(document).not.toContain("Not reached");
  });

  it.each([
    ["a malformed external", "hyperlink", "http://[placeholder]/", "External"],
    ["a space-padded malformed", "hyperlink", " http://[placeholder]/", "Internal"],
    ["a UNC", "hyperlink", String.raw`\\server\share\report.docx`, "Internal"],
    ["a malformed UNC", "hyperlink", String.raw`\\[server]\share`, "Internal"],
    ["a malformed internal", "hyperlink", "/&#9;/[placeholder]", "Internal"],
    ["a tab-split protocol-relative", "hyperlink", "/&#9;/example.com/x", "Internal"],
    ["a tab-split javascript", "hyperlink", "javascript&#9;:alert(1)", "Internal"],
    ["a tab-split file", "hyperlink", "file&#9;:///etc/passwd", "Internal"],
    ["a tab-split UNC", "hyperlink", String.raw`\&#9;\server\share`, "Internal"],
    ["a line-split web", "header", "http&#10;://example.com/", "Internal"],
    ["a line-split same-scheme", "header", "http&#13;s:header.xml", "Internal"],
  ])("drops %s %s relationship while keeping body text", async (_, role, target, mode) => {
    const result = await prepared(
      wordFile(
        paragraph("Body text"),
        {},
        "",
        `<Relationship Id="badLink" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${role}" Target="${target}" TargetMode="${mode}"/>`,
      ),
    );
    expect(result.truncated).toBe(false);
    expect(result.part("word/document.xml")).toContain("Body text");
    expect(result.part("word/_rels/document.xml.rels")).not.toContain("badLink");
  });

  // Read as the part list reads it, so the header is counted and its reference kept.
  it("keeps a header whose part name has a literal ?", async () => {
    const header = `<w:hdr ${W}>${paragraph("Header")}</w:hdr>`;
    const result = await prepared(
      wordFile(
        paragraph("Body text"),
        {},
        `<w:headerReference w:type="default" r:id="header"/>`,
        relationship("header", "header.xml?v=1"),
        { "word/header.xml?v=1": header },
      ),
    );
    expect(result.part("word/document.xml")).toContain("w:headerReference");
    expect(result.part("word/header.xml?v=1")).toBe(header);
  });

  // Trimming these spaces would alias the target to the document itself.
  it.each(["&#160;", "&#65279;"])("keeps %s in a relationship target", async (space) => {
    const result = await prepared(
      wordFile(
        paragraph("Body text"),
        {},
        "",
        relationship("header", `${space}/word/document.xml`),
      ),
    );
    expect(result.part("word/document.xml")).toContain("Body text");
  });
});

describe("Word relationship targets", () => {
  it.each([" https://", "\\\\my server\\share"])(
    "drops untrimmed or UNC hyperlink relationships without failing (%s)",
    async (target) => {
      const result = await prepared(
        wordFile(
          paragraph("Body text"),
          {},
          "",
          `<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${target}"/>`,
        ),
      );
      expect(result.truncated).toBe(false);
      expect(result.part("word/document.xml")).toContain("Body text");
      expect(result.part("word/_rels/document.xml.rels")).not.toContain("rId9");
    },
  );

  it("drops several relationships and keeps the ones between them", async () => {
    const hyperlink = (id: string, target: string) =>
      `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${target}" TargetMode="External"/>`;
    const result = await prepared(
      await wordFile(
        paragraph("Body text"),
        {},
        "",
        hyperlink("drop1", " https://") +
          hyperlink("keep", "https://example.com/") +
          hyperlink("drop2", "\\\\server\\share"),
      ),
    );
    expect(await result.part("word/_rels/document.xml.rels")).toBe(
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${hyperlink("keep", "https://example.com/")}</Relationships>`,
    );
  });

  it.each([
    ["header 1.xml", "word/header 1.xml"],
    ["/word/header 1.xml", "word/header 1.xml"],
    ["%2E%2E/word/header 1.xml", "word/header 1.xml"],
  ])("keeps header references whose literal ZIP path matches %s", async (target, zipPath) => {
    const result = await prepared(
      wordFile(
        paragraph("Body text"),
        {},
        '<w:headerReference w:type="default" r:id="hdr"/>',
        `<Relationship Id="hdr" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="${target}"/>`,
        { [zipPath]: `<w:hdr ${W}>${paragraph("Header text")}</w:hdr>` },
      ),
    );
    expect(result.truncated).toBe(false);
    expect(result.part("word/document.xml")).toContain("<w:headerReference");
    expect(result.part(zipPath)).toContain("Header text");
  });

  it("rejects %2e-encoded parent traversal aliasing word/document.xml", async () => {
    await expect(
      prepareOffice(
        wordFile(
          paragraph("Body text"),
          {},
          "",
          `<Relationship Id="hdr" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="%2e%2e/word/document.xml"/>`,
        ),
        "docx",
      ),
    ).rejects.toMatchObject({ code: "word-limited-aliased-part" });
  });
});

function workbookFile(
  target: string,
  sheetPath: string,
  extraRels = "",
  targetMode = "Internal",
  workbookPath = "xl/workbook.xml",
  files: Record<string, string> = {},
) {
  const slash = workbookPath.lastIndexOf("/") + 1;
  return zipFixture({
    "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/${workbookPath}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>`,
    "_rels/.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationship("officeDocument", workbookPath)}</Relationships>`,
    [workbookPath]: `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ${R}><sheets><sheet name="Sample" sheetId="1" r:id="sheet"/></sheets></workbook>`,
    [`${workbookPath.slice(0, slash)}_rels/${workbookPath.slice(slash)}.rels`]: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="sheet" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${target}" TargetMode="${targetMode}"/>${extraRels}</Relationships>`,
    [sheetPath]: `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>42</v></c></row></sheetData></worksheet>`,
    ...files,
  }).buffer;
}

describe("Workbook relationship targets", () => {
  const prepare = async (bytes: ArrayBuffer) => {
    const result = await prepareOffice(bytes, "xlsx");
    return { truncated: result.truncated, part: zipEntries(result.bytes).text };
  };

  it.each(["sheet 1.xml", "sheet%201.xml", "sheet#1.xml"])(
    "prepares a worksheet whose ZIP name matches its target literally (%s)",
    async (name) => {
      const result = await prepare(workbookFile(`worksheets/${name}`, `xl/worksheets/${name}`));
      expect(result.truncated).toBe(false);
      expect(result.part(`xl/worksheets/${name}`)).toContain("42");
    },
  );

  it.each<[string, string, string, Record<string, string>]>([
    ["a worksheet whose relationship is external", "workbook-sheet-count", "External", {}],
    [
      "package relationships with a DOCTYPE",
      "office-xml-declarations",
      "Internal",
      { "_rels/.rels": "<!DOCTYPE Relationships><Relationships/>" },
    ],
  ])("refuses %s", async (_, code, targetMode, files) => {
    await expect(
      prepare(
        workbookFile(
          "worksheets/sheet2.xml",
          "xl/worksheets/sheet2.xml",
          "",
          targetMode,
          "xl/workbook.xml",
          files,
        ),
      ),
    ).rejects.toMatchObject({ code });
  });

  it.each<[string, string, string, Record<string, string>]>([
    ["workbook.xml", "worksheets/sheet1.xml", "worksheets/sheet1.xml", {}],
    ["book/main.xml", "../sheets/a&amp;b.xml", "sheets/a&b.xml", {}],
    ["book/main", "/sheets/sheet1.xml", "sheets/sheet1.xml", {}],
    [
      "xl/workbook2.xml",
      "worksheets/sheet1.xml",
      "xl/worksheets/sheet1.xml",
      {
        "xl/workbook.xml": "<workbook><sheets/></workbook>",
        "xl/_rels/workbook.xml.rels": "<Relationships/>",
      },
    ],
  ])(
    "moves a workbook found through package relationships (%s) to the engine's path",
    async (workbookPath, target, sheetPath, files) => {
      const result = await prepare(
        workbookFile(target, sheetPath, "", "Internal", workbookPath, files),
      );
      expect(result.part("xl/workbook.xml")).toContain('name="Sample"');
      expect(result.part("xl/_rels/workbook.xml.rels")).toContain(
        `Target="/${sheetPath.replace("&", "&amp;")}"`,
      );
      expect(result.part(sheetPath)).toContain("42");
    },
  );
});

describe("Worksheet bounding", () => {
  it.each([
    ["Transitional", "", ' xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'],
    ["Strict", "x:", ' xmlns:x="http://purl.oclc.org/ooxml/spreadsheetml/main"'],
    ["un-namespaced", "", ""],
  ])("omits shared and inline phonetic runs in %s XML", async (_, p, namespace) => {
    const run = `<${p}rPh sb="0"\r\n eb="2"><${p}t>カンジ🐈</${p}t></${p}rPh>`;
    const emptyRun = `<${p}rPh sb="0" eb="2"/>`;
    const markup = `<${p}t xml:space="preserve"> 漢😀 </${p}t><!-- <rPh/> --><${p}t><![CDATA[<rPh><t>literal</t></rPh>]]>&lt;rPh&gt;字</${p}t>`;
    const controls = `<other:rPh><other:t>foreign</other:t></other:rPh><${p}phoneticPr fontId="0"/>`;
    const strings = (content: string) =>
      `<${p}sst${namespace} xmlns:other="urn:other"><${p}si>${content}</${p}si><${p}si><${p}t>次</${p}t></${p}si></${p}sst>`;
    const sheet = (content: string) =>
      `<${p}worksheet${namespace} xmlns:other="urn:other"><${p}sheetData><${p}row r="1"><${p}c r="A1" t="s"><${p}v>0</${p}v></${p}c><${p}c r="B1" t="inlineStr"><${p}is>${content}</${p}is></${p}c></${p}row></${p}sheetData></${p}worksheet>`;
    const target = "worksheets/sheet1.xml";
    const path = `xl/${target}`;
    const original = markup + run + emptyRun + run + controls;
    const result = await prepareOffice(
      workbookFile(target, path, "", "Internal", "xl/workbook.xml", {
        [path]: sheet(original),
        "xl/sharedStrings.xml": strings(original),
      }),
      "xlsx",
    );
    const zip = zipEntries(result.bytes);
    expect(result.truncated).toBe(false);
    expect(zip.text("xl/sharedStrings.xml")).toBe(strings(markup + controls));
    expect(zip.text(path)).toBe(sheet(markup + controls));
  });

  it("counts displayed text against the shared and inline string limits", async () => {
    const visible = "字".repeat(4094) + "😀";
    const text = `<t>${visible}</t><rPh sb="0" eb="2"><t>読み</t></rPh>`;
    const sheet = `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is>${text}</is></c></row></sheetData></worksheet>`;
    const target = "worksheets/sheet1.xml";
    const path = `xl/${target}`;
    const result = await prepareOffice(
      workbookFile(target, path, "", "Internal", "xl/workbook.xml", {
        [path]: sheet,
        "xl/sharedStrings.xml": `<sst><si>${text}</si></sst>`,
      }),
      "xlsx",
    );
    const zip = zipEntries(result.bytes);
    expect(result.truncated).toBe(false);
    expect(zip.text(path)).toBe(sheet.replace(text, `<t>${visible}</t>`));
  });

  it("preserves form control and OLE anchors when bounding a worksheet", async () => {
    const transitional = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
    const strict = "http://purl.oclc.org/ooxml/spreadsheetml/main";
    const anchor = `<anchor moveWithCells="1"><from><xdr:col>1</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></from><to><xdr:col>2</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>0</xdr:rowOff></to></anchor>`;
    const worksheet = `<worksheet xmlns="${transitional}" ${R} xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing">
      <sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Buy milk</t></is></c><c r="B1"><v>42</v></c></row></sheetData>
      <oleObjects><mc:AlternateContent><mc:Choice Requires="x14"><oleObject progId="Package" shapeId="1026" r:id="rId4"><objectPr>${anchor}</objectPr></oleObject></mc:Choice></mc:AlternateContent></oleObjects>
      <controls><mc:AlternateContent><mc:Choice Requires="x14"><control shapeId="1025" r:id="rId3" name="Check Box 1"><controlPr>${anchor}</controlPr></control></mc:Choice></mc:AlternateContent></controls>
    </worksheet>`;
    const target = "worksheets/sheet1.xml";
    const sheetPath = `xl/${target}`;
    const file = (xml: string) =>
      workbookFile(target, sheetPath, "", "Internal", "xl/workbook.xml", { [sheetPath]: xml });
    const result = await prepareOffice(file(worksheet), "xlsx");
    expect(result.truncated).toBe(false);
    expect(zipEntries(result.bytes).text(sheetPath)).toBe(worksheet);

    for (const namespace of [transitional, strict, ""]) {
      const xmlns = namespace ? ` xmlns="${namespace}"` : "";
      const invalid = `<worksheet${xmlns}><sheetData/><row r="1"/></worksheet>`;
      await expect(prepareOffice(file(invalid), "xlsx")).rejects.toMatchObject({
        code: "workbook-structure",
      });
    }
  });
});

describe("Case-insensitive XML size limits", () => {
  it("rejects uppercase .XML entries exceeding 8 MiB in office archives", async () => {
    const bytes = zipFixture(
      { "ppt/slides/slide1.XML": new Uint8Array(8 * 1024 * 1024 + 1) },
      { deflate: true },
    );
    await expect(prepareOffice(bytes.buffer, "pptx")).rejects.toMatchObject({
      code: "office-too-large-expanded",
    });
  });

  it("aborts office archive decompression when the caller's AbortSignal fires", async () => {
    const bytes = wordFile(paragraph("Hello"));
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      boundedArchive({ type: "open", kind: "docx", bytes }, undefined, preAborted.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    await expect(prepareOffice(bytes, "docx", undefined, preAborted.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
  });
});
