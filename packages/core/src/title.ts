// A document's name lives outside its text. Exports open with it as an H1 unless the
// text's first line already is an H1, in either markdown form ("# Title", or a line
// underlined with "===").

const ATX_H1 = /^ {0,3}#(?:[ \t]|$)/;
const SETEXT_H1_UNDERLINE = /^ {0,3}=+[ \t]*$/;

export function withTitleHeading(name: string, text: string): string {
  const [first = "", second = ""] = text.replace(/^(?:[ \t]*\n)+/, "").split("\n");
  const opensWithH1 = ATX_H1.test(first) || (first.trim() !== "" && SETEXT_H1_UNDERLINE.test(second));
  return opensWithH1 ? text : `# ${name}\n\n${text}`;
}
