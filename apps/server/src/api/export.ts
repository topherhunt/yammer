// Document export, opening with the name as an H1. ".md" is the text; ".docx" is built in pure JS (no pandoc, no
// system binary, plan.md sec 5): marked's token tree is walked into a `docx` Document,
// so page setup, styles and spacing are ours rather than a converter's defaults.

import { marked, type MarkedToken, type Token, type Tokens } from "marked";
import {
  AlignmentType,
  BorderStyle,
  Document,
  ExternalHyperlink,
  HeadingLevel,
  LevelFormat,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
  type ILevelsOptions,
  type INumberingOptions,
  type ParagraphChild,
} from "docx";
import { withTitleHeading } from "@yammer/core";
import { sanitizeFilename } from "./validation";

export interface ExportedFile {
  filename: string;
  contentType: string;
  body: string | ArrayBuffer;
}

const DOCX_CONTENT_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

export async function exportDocument(
  name: string,
  text: string,
  format: "md" | "docx",
): Promise<ExportedFile> {
  const base = sanitizeFilename(name);
  const titled = withTitleHeading(name, text);

  if (format === "md") {
    return {
      filename: `${base}.md`,
      contentType: "text/markdown; charset=utf-8",
      body: titled,
    };
  }

  const buffer = await Packer.toBuffer(markdownToDocx(name, titled));
  const body = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
  return { filename: `${base}.docx`, contentType: DOCX_CONTENT_TYPE, body };
}

// Sizes: `size` is in half-points; spacing and indents are in twips (1/20 pt, 1440 per inch).
const FONT = "Georgia";
const MONO = "Courier New";
const TEXT_COLOR = "222222";
const MUTED_COLOR = "555555";
const RULE_COLOR = "BBBBBB";
const PARAGRAPH_AFTER = 200;
const LIST_ITEM_AFTER = 60;
const LIST_INDENT = 360;

function markdownToDocx(title: string, text: string): Document {
  const builder = new DocxBuilder();
  const children = builder.blocks(marked.lexer(text), { listLevel: -1, quote: false });
  return new Document({
    title,
    creator: "Yammer",
    styles: {
      default: {
        document: {
          run: { font: FONT, size: 22, color: TEXT_COLOR },
          paragraph: { spacing: { after: PARAGRAPH_AFTER, line: 276 } },
        },
        heading1: headingStyle(40, 360),
        heading2: headingStyle(32, 320),
        heading3: headingStyle(26, 280),
        heading4: headingStyle(24, 240),
        heading5: headingStyle(22, 240),
        heading6: headingStyle(22, 240, true),
        hyperlink: { run: { color: "1155CC", underline: {} } },
      },
      paragraphStyles: [
        {
          id: "Quote",
          name: "Quote",
          basedOn: "Normal",
          run: { italics: true, color: MUTED_COLOR },
          paragraph: {
            indent: { left: LIST_INDENT },
            border: { left: { style: BorderStyle.SINGLE, size: 18, color: RULE_COLOR, space: 12 } },
          },
        },
        {
          id: "CodeBlock",
          name: "Code Block",
          basedOn: "Normal",
          run: { font: MONO, size: 19 },
          paragraph: { shading: { fill: "F3F3F3" }, spacing: { line: 240 } },
        },
      ],
    },
    numbering: { config: builder.numbering },
    sections: [
      {
        properties: {
          page: {
            size: { width: 12240, height: 15840 },
            margin: { top: 1440, right: 1440, bottom: 1440, left: 1440 },
          },
        },
        // A section needs at least one paragraph to be a valid document.
        children: children.length > 0 ? children : [new Paragraph({})],
      },
    ],
  });
}

function headingStyle(size: number, before: number, italics = false) {
  return {
    run: { bold: true, size, italics },
    paragraph: { spacing: { before, after: 120 }, keepNext: true, keepLines: true },
  };
}

interface BlockContext {
  /** -1 outside a list; otherwise the nesting level of the enclosing list. */
  listLevel: number;
  /** The paragraph that starts a list item carries its bullet or number. */
  numbering?: { reference: string; level: number; instance: number };
  /** The last paragraph of an outermost list gets the full paragraph gap; other list paragraphs sit close. */
  listEnd?: boolean;
  quote: boolean;
}

interface RunFormat {
  bold?: boolean;
  italics?: boolean;
  strike?: boolean;
  code?: boolean;
  link?: boolean;
}

class DocxBuilder {
  readonly numbering: INumberingOptions["config"][number][] = [
    { reference: "bullets", levels: listLevels(() => LevelFormat.BULLET, ["•", "◦", "▪"]) },
  ];
  private listCount = 0;

  blocks(tokens: Token[], ctx: BlockContext): (Paragraph | Table)[] {
    return tokens.flatMap((token) => this.block(token, ctx));
  }

  private block(token: Token, ctx: BlockContext): (Paragraph | Table)[] {
    const t = token as MarkedToken;
    switch (t.type) {
      case "space":
      case "def":
        return [];
      case "heading":
        return [new Paragraph({ heading: HEADINGS[t.depth - 1], children: this.inline(t.tokens, {}) })];
      case "paragraph":
        return [this.paragraph(t.tokens, ctx)];
      case "text":
        return [this.paragraph(t.tokens ?? [t], ctx)];
      case "html":
        return [this.paragraph([{ type: "text", raw: t.raw, text: t.text.trimEnd() }], ctx)];
      case "blockquote":
        return this.blocks(t.tokens, { ...ctx, quote: true });
      case "list":
        return this.list(t, ctx);
      case "code":
        return [
          new Paragraph({
            style: "CodeBlock",
            children: t.text.split("\n").map((line, i) => new TextRun({ text: line, font: MONO, break: i > 0 ? 1 : 0 })),
          }),
        ];
      case "hr":
        return [
          new Paragraph({ border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: RULE_COLOR, space: 1 } } }),
        ];
      case "table":
        return [this.table(t)];
      default:
        throw new Error(`docx export: unhandled markdown block token "${(t as Token).type}"`);
    }
  }

  private paragraph(tokens: Token[], ctx: BlockContext): Paragraph {
    const nested = ctx.listLevel >= 0;
    return new Paragraph({
      style: ctx.quote ? "Quote" : undefined,
      numbering: ctx.numbering,
      // Continuation paragraphs inside a list item line up with the item's text.
      indent: nested && !ctx.numbering ? { left: LIST_INDENT * (ctx.listLevel + 2) } : undefined,
      spacing: nested && !ctx.listEnd ? { after: LIST_ITEM_AFTER } : undefined,
      children: this.inline(tokens, {}),
    });
  }

  private list(list: Tokens.List, ctx: BlockContext): (Paragraph | Table)[] {
    const level = ctx.listLevel + 1;
    let reference = "bullets";
    if (list.ordered) {
      reference = `ordered-${this.numbering.length}`;
      const start = list.start === "" ? 1 : list.start;
      this.numbering.push({ reference, levels: listLevels((lvl) => ORDERED_FORMATS[lvl % 3]!, [], start) });
    }
    const instance = ++this.listCount;
    const endsOuter = level === 0 || ctx.listEnd === true;
    return list.items.flatMap((item, j) => {
      const tokens = item.task ? withCheckbox(item) : item.tokens;
      const lastItem = j === list.items.length - 1;
      return tokens.flatMap((token, i) =>
        this.block(token, {
          ...ctx,
          listLevel: level,
          numbering: i === 0 ? { reference, level, instance } : undefined,
          listEnd: endsOuter && lastItem && i === tokens.length - 1,
        }),
      );
    });
  }

  private table(table: Tokens.Table): Table {
    const row = (cells: Tokens.TableCell[], header: boolean) =>
      new TableRow({
        tableHeader: header,
        children: cells.map(
          (cell, i) =>
            new TableCell({
              shading: header ? { fill: "F3F3F3" } : undefined,
              margins: { top: 60, bottom: 60, left: 100, right: 100 },
              children: [
                new Paragraph({
                  spacing: { after: 0 },
                  alignment: ALIGNMENTS[table.align[i] ?? "left"],
                  children: this.inline(cell.tokens, { bold: header }),
                }),
              ],
            }),
        ),
      });
    return new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      rows: [row(table.header, true), ...table.rows.map((cells) => row(cells, false))],
    });
  }

  private inline(tokens: Token[], fmt: RunFormat): ParagraphChild[] {
    return tokens.flatMap((token): ParagraphChild[] => {
      const t = token as MarkedToken;
      switch (t.type) {
        case "text":
          return t.tokens ? this.inline(t.tokens, fmt) : [run(t.text, fmt)];
        case "escape":
        case "html":
          return [run(t.text, fmt)];
        case "strong":
          return this.inline(t.tokens, { ...fmt, bold: true });
        case "em":
          return this.inline(t.tokens, { ...fmt, italics: true });
        case "del":
          return this.inline(t.tokens, { ...fmt, strike: true });
        case "codespan":
          return [run(t.text, { ...fmt, code: true })];
        case "br":
          return [new TextRun({ break: 1 })];
        case "link":
          return [new ExternalHyperlink({ link: t.href, children: this.inline(t.tokens, { ...fmt, link: true }) })];
        case "image":
          // The server never fetches remote content, so an image exports as a link to it.
          return [new ExternalHyperlink({ link: t.href, children: [run(t.text || t.href, { ...fmt, link: true })] })];
        default:
          throw new Error(`docx export: unhandled markdown inline token "${(t as Token).type}"`);
      }
    });
  }
}

function run(text: string, fmt: RunFormat): TextRun {
  return new TextRun({
    text,
    bold: fmt.bold,
    italics: fmt.italics,
    strike: fmt.strike,
    style: fmt.link ? "Hyperlink" : undefined,
    // Repeats the default font on every run: some renderers (Quick Look, Pages) ignore the document default.
    font: fmt.code ? MONO : FONT,
    shading: fmt.code ? { fill: "F3F3F3" } : undefined,
  });
}

// marked keeps a task item's checkbox as a flag, not a token.
function withCheckbox(item: Tokens.ListItem): Token[] {
  const box = { type: "text", raw: "", text: item.checked ? "☑ " : "☐ " } as Tokens.Text;
  const [first, ...rest] = item.tokens as Tokens.Generic[];
  if (first?.type !== "text" && first?.type !== "paragraph") return [box, ...item.tokens];
  return [{ ...first, tokens: [box, ...(first.tokens ?? [first])] } as Token, ...rest];
}

const HEADINGS = [
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4,
  HeadingLevel.HEADING_5,
  HeadingLevel.HEADING_6,
];

const ORDERED_FORMATS = [LevelFormat.DECIMAL, LevelFormat.LOWER_LETTER, LevelFormat.LOWER_ROMAN];

const ALIGNMENTS = { left: AlignmentType.LEFT, center: AlignmentType.CENTER, right: AlignmentType.RIGHT };

function listLevels(
  format: (level: number) => (typeof LevelFormat)[keyof typeof LevelFormat],
  bullets: string[],
  start = 1,
): ILevelsOptions[] {
  return Array.from({ length: 9 }, (_, level) => ({
    level,
    format: format(level),
    text: bullets.length > 0 ? bullets[level % bullets.length]! : `%${level + 1}.`,
    start: level === 0 ? start : 1,
    alignment: AlignmentType.LEFT,
    style: { paragraph: { indent: { left: LIST_INDENT * (level + 2), hanging: LIST_INDENT } } },
  }));
}
