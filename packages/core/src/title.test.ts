import { describe, it, expect } from "vitest";
import { withTitleHeading } from "./title";

describe("withTitleHeading", () => {
  it("opens text that has no top-level heading with the name as an H1", () => {
    expect(withTitleHeading("Woodchuck", "How much wood?")).toBe("# Woodchuck\n\nHow much wood?");
  });

  it("adds the title above a document that opens with a lower-level heading", () => {
    expect(withTitleHeading("Plan", "## April\n\nbody")).toBe("# Plan\n\n## April\n\nbody");
  });

  it.each([
    ["an H1 that differs from the name", "# Something else\n\nbody"],
    ["an H1 after blank lines", "\n\n# Plan\n\nbody"],
    ["an indented H1", "   # Plan"],
    ["an underlined (setext) H1", "Plan\n====\n\nbody"],
  ])("leaves text that already opens with %s unchanged", (_label, text) => {
    expect(withTitleHeading("Plan", text)).toBe(text);
  });

  it("does not mistake a hashtag or an H2 underline for an H1", () => {
    expect(withTitleHeading("Tags", "#yammer rocks")).toBe("# Tags\n\n#yammer rocks");
    expect(withTitleHeading("Rule", "Intro\n----")).toBe("# Rule\n\nIntro\n----");
  });

  it("titles an empty document", () => {
    expect(withTitleHeading("Untitled", "")).toBe("# Untitled\n\n");
  });
});
