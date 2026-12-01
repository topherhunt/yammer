import { describe, it, expect } from "vitest";
import { unzipSync, strFromU8 } from "fflate";
import { exportDocument } from "./export";

async function docxParts(text: string) {
  const file = await exportDocument("Doc", text, "docx");
  const zip = unzipSync(new Uint8Array(file.body as ArrayBuffer));
  const part = (path: string) => strFromU8(zip[path]!);
  return {
    document: part("word/document.xml"),
    styles: part("word/styles.xml"),
    numbering: part("word/numbering.xml"),
    rels: part("word/_rels/document.xml.rels"),
  };
}

// The text of each <w:p> in document order, with its paragraph properties.
function paragraphs(documentXml: string): { text: string; pPr: string; xml: string }[] {
  return [...documentXml.matchAll(/<w:p>([\s\S]*?)<\/w:p>/g)].map((m) => ({
    xml: m[1]!,
    pPr: /<w:pPr>([\s\S]*?)<\/w:pPr>/.exec(m[1]!)?.[1] ?? "",
    text: [...m[1]!.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map((t) => t[1]).join(""),
  }));
}

// The paragraphs after the title heading every export opens with (docxParts names the document "Doc").
function body(documentXml: string) {
  const [title, ...rest] = paragraphs(documentXml);
  expect(title!.text).toBe("Doc");
  return rest;
}

describe("exportDocument", () => {
  it("returns the markdown under the document's name as an H1, with a sanitized .md filename", async () => {
    const file = await exportDocument("My Notes!", "## Hi\n\nbody", "md");
    expect(file.filename).toBe("My_Notes.md");
    expect(file.contentType).toContain("text/markdown");
    expect(file.body).toBe("# My Notes!\n\n## Hi\n\nbody");
  });

  it("adds no title when the text already opens with an H1", async () => {
    const md = await exportDocument("Plan", "\n# April goals\n\nbody", "md");
    expect(md.body).toBe("\n# April goals\n\nbody");
    const { document } = await docxParts("# April goals\n\nbody");
    expect(paragraphs(document).map((p) => p.text)).toEqual(["April goals", "body"]);
  });

  it("opens the .docx with the document's name as a Heading 1", async () => {
    const { document } = await docxParts("body");
    const [title] = paragraphs(document);
    expect(title!.text).toBe("Doc");
    expect(title!.pPr).toContain('<w:pStyle w:val="Heading1"/>');
  });

  it("converts markdown into a .docx whose body holds the document's text", async () => {
    const file = await exportDocument("Report", "Some **bold** text.", "docx");
    expect(file.filename).toBe("Report.docx");
    expect(file.contentType).toContain("wordprocessingml.document");
    const { document } = await docxParts("## Section\n\nSome **bold** text.");
    expect(body(document).map((p) => p.text)).toEqual(["Section", "Some bold text."]);
  });

  it("lays out a US Letter page with 1-inch margins, section properties last in the body", async () => {
    const { document } = await docxParts("Hello.");
    // OOXML requires the body's sectPr to be its last child; apps that are strict about it ignore one placed elsewhere.
    expect(document).toMatch(/<w:sectPr>[\s\S]*<\/w:sectPr>\s*<\/w:body>/);
    expect(document).toMatch(/<w:pgSz w:w="12240" w:h="15840"/);
    for (const side of ["top", "right", "bottom", "left"]) {
      expect(document).toContain(`w:${side}="1440"`);
    }
  });

  it("puts space after body paragraphs by default", async () => {
    const { document, styles } = await docxParts("One.\n\nTwo.");
    const bodyParagraphs = body(document);
    const defaults = /<w:pPrDefault>([\s\S]*?)<\/w:pPrDefault>/.exec(styles)![1]!;
    const after = Number(/<w:spacing[^>]*w:after="(\d+)"/.exec(defaults)![1]);
    expect(after).toBeGreaterThanOrEqual(160);
    // Body paragraphs carry no spacing of their own that could override the default.
    for (const p of bodyParagraphs) expect(p.pPr).not.toContain("w:spacing");
  });

  it("keeps bold, italic, strikethrough and inline code formatting", async () => {
    const { document } = await docxParts("A **b** *i* ~~s~~ `c`");
    const runs = [...document.matchAll(/<w:r>([\s\S]*?)<\/w:r>/g)].map((m) => m[1]!);
    const run = (t: string) => runs.find((r) => r.includes(`>${t}</w:t>`))!;
    expect(run("b")).toContain("<w:b/>");
    expect(run("i")).toContain("<w:i/>");
    expect(run("s")).toContain("<w:strike/>");
    expect(run("c")).toMatch(/<w:rFonts [^>]*w:ascii="Courier New"/);
  });

  it("styles headings with the built-in Heading styles", async () => {
    const { document } = await docxParts("## Two\n\n### Three\n\n#### Four");
    expect(body(document).map((p) => /w:pStyle w:val="(\w+)"/.exec(p.pPr)?.[1])).toEqual([
      "Heading2",
      "Heading3",
      "Heading4",
    ]);
  });

  it("numbers ordered lists from their written start and restarts each list", async () => {
    const { document, numbering } = await docxParts("3. c\n4. d\n\nBreak.\n\n1. a\n2. b");
    const numIds = body(document)
      .filter((p) => p.pPr.includes("<w:numPr>"))
      .map((p) => /<w:numId w:val="(\d+)"/.exec(p.pPr)![1]);
    expect(numIds).toHaveLength(4);
    expect(numIds[0]).toBe(numIds[1]);
    expect(numIds[2]).toBe(numIds[3]);
    expect(numIds[0]).not.toBe(numIds[2]);
    expect(numbering).toContain('<w:start w:val="3"/>');
  });

  it("nests sublists one level deeper", async () => {
    const { document } = await docxParts("- outer\n  - inner");
    const levels = body(document).map((p) => /<w:ilvl w:val="(\d)"/.exec(p.pPr)?.[1]);
    expect(levels).toEqual(["0", "1"]);
  });

  it("keeps list items close together and leaves the paragraph gap after the list", async () => {
    const { document } = await docxParts("- a\n- b\n  - b1\n  - b2\n- c\n\nAfter.");
    const after = body(document).map((p) => /<w:spacing[^>]*w:after="(\d+)"/.exec(p.pPr)?.[1]);
    // a, b, b1, b2 tight; c ends the list and inherits the default gap, like "After." does.
    expect(after).toEqual(["60", "60", "60", "60", undefined, undefined]);
  });

  it("exports code blocks, tables, rules and raw HTML with their text", async () => {
    const { document } = await docxParts(
      "```\nline one\nline two\n```\n\n| H1 | H2 |\n| -- | -- |\n| x | y |\n\n---\n\n<div>raw</div>",
    );
    const texts = body(document).map((p) => p.text);
    expect(texts).toEqual(["line oneline two", "H1", "H2", "x", "y", "", "&lt;div&gt;raw&lt;/div&gt;"]);
    expect(document).toContain("<w:tbl>");
    expect(document).toContain('<w:pStyle w:val="CodeBlock"/>');
  });

  it("exports links as clickable hyperlinks", async () => {
    const { document, rels } = await docxParts("See [the site](https://example.com).");
    expect(document).toMatch(/<w:hyperlink [^>]*r:id="[^"]+"[\s\S]*the site/);
    expect(rels).toContain('Target="https://example.com"');
  });

  it("keeps literal characters that markdown would escape in HTML", async () => {
    const { document } = await docxParts("Tom & Jerry <3 \\*stars\\*");
    expect(body(document)[0]!.text).toBe("Tom &amp; Jerry &lt;3 *stars*");
  });

  it.each([["empty", ""], ["whitespace-only", "  \n\n "]])(
    "exports a %s document as a valid .docx",
    async (_label, text) => {
      const { document } = await docxParts(text);
      expect(body(document)).toEqual([]);
    },
  );
});
