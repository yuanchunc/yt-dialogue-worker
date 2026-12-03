import { describe, it, expect } from "vitest";
import { extractChapters } from "../src/services/session";

describe("extractChapters", () => {
  it("splits markdown into H2 chapters with deterministic ids", () => {
    const md = [
      "# 主标题",
      "",
      "intro paragraph",
      "",
      "## 第一章",
      "content one",
      "### 小节",
      "more",
      "",
      "## 第二章",
      "content two",
    ].join("\n");

    const chapters = extractChapters(md);
    expect(chapters.map((c) => c.id)).toEqual(["ch-1", "ch-2"]);
    expect(chapters.map((c) => c.index)).toEqual([1, 2]);
    expect(chapters.map((c) => c.title)).toEqual(["第一章", "第二章"]);
    expect(chapters[0].content).toBe("content one\n### 小节\nmore");
    expect(chapters[1].content).toBe("content two");
  });

  it("ignores H1 preamble and H3 headings from chapter boundaries", () => {
    const md = "# Title\n\npreamble\n\n## Only Chapter\nbody";
    const chapters = extractChapters(md);
    expect(chapters).toHaveLength(1);
    expect(chapters[0].id).toBe("ch-1");
    expect(chapters[0].content).toBe("body");
  });

  it("strips markdown emphasis from titles", () => {
    const md = "## **Bold** Title\nbody";
    const chapters = extractChapters(md);
    expect(chapters[0].title).toBe("Bold Title");
  });

  it("returns empty array when no H2 present", () => {
    expect(extractChapters("# only h1\n\nno chapters here")).toEqual([]);
  });
});
