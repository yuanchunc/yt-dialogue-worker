import { describe, it, expect } from "vitest";
import {
  parseVideoId,
  parseTranscriptXML,
  parseTranscriptJSON3,
  decodeHtmlEntities,
  cleanCueText,
  cleanAndMergeTranscript,
} from "../src/services/youtube";

describe("parseVideoId", () => {
  it("parses watch URLs", () => {
    expect(parseVideoId("https://www.youtube.com/watch?v=xRh2sVcNXQ8")).toBe("xRh2sVcNXQ8");
    expect(parseVideoId("https://youtube.com/watch?v=xRh2sVcNXQ8&t=30s")).toBe("xRh2sVcNXQ8");
  });

  it("parses youtu.be short URLs", () => {
    expect(parseVideoId("https://youtu.be/xRh2sVcNXQ8")).toBe("xRh2sVcNXQ8");
    expect(parseVideoId("https://youtu.be/xRh2sVcNXQ8?si=abc")).toBe("xRh2sVcNXQ8");
  });

  it("parses shorts and embed URLs", () => {
    expect(parseVideoId("https://www.youtube.com/shorts/xRh2sVcNXQ8")).toBe("xRh2sVcNXQ8");
    expect(parseVideoId("https://www.youtube.com/embed/xRh2sVcNXQ8")).toBe("xRh2sVcNXQ8");
  });

  it("accepts a bare 11-char id", () => {
    expect(parseVideoId("xRh2sVcNXQ8")).toBe("xRh2sVcNXQ8");
  });

  it("rejects invalid inputs", () => {
    expect(parseVideoId("https://example.com/watch?v=xRh2sVcNXQ8")).toBeNull();
    expect(parseVideoId("https://www.youtube.com/watch?v=short")).toBeNull();
    expect(parseVideoId("")).toBeNull();
    expect(parseVideoId("not a url")).toBeNull();
  });
});

describe("decodeHtmlEntities", () => {
  it("decodes named and numeric entities", () => {
    expect(decodeHtmlEntities("A &amp; B &#39;c&#39; &quot;d&quot; &lt;e&gt;")).toBe("A & B 'c' \"d\" <e>");
  });
});

describe("parseTranscriptXML", () => {
  it("parses start/dur and decodes entities", () => {
    const xml =
      '<transcript><text start="0.5" dur="2.3">Hello &amp; welcome</text><text start="2.8" dur="1.0">[Music]</text></transcript>';
    const cues = parseTranscriptXML(xml);
    expect(cues).toHaveLength(2);
    expect(cues[0]).toMatchObject({ start: 0.5, dur: 2.3, text: "Hello & welcome" });
    expect(cues[1].text).toBe("[Music]");
  });
});

describe("parseTranscriptJSON3", () => {
  it("parses events with segs", () => {
    const raw = JSON.stringify({
      events: [
        { tStartMs: 500, dDurationMs: 2300, segs: [{ utf8: "Hello " }, { utf8: "world" }] },
        { tStartMs: 2800, dDurationMs: 1000, segs: [{ utf8: "next" }] },
      ],
    });
    const cues = parseTranscriptJSON3(raw);
    expect(cues).toHaveLength(2);
    expect(cues[0]).toMatchObject({ start: 0.5, dur: 2.3, text: "Hello world" });
  });

  it("returns empty array on malformed JSON", () => {
    expect(parseTranscriptJSON3("not json")).toEqual([]);
  });
});

describe("cleanCueText", () => {
  it("removes noise brackets and duplicate words", () => {
    expect(cleanCueText("[Music] the the quick")).toBe("the quick");
    expect(cleanCueText("[Applause]   we we think")).toBe("we think");
  });
});

describe("cleanAndMergeTranscript", () => {
  it("merges into ~30s windows with timestamps", () => {
    const cues = [
      { start: 0, dur: 5, text: "first" },
      { start: 5, dur: 5, text: "second" },
      { start: 25, dur: 10, text: "third" },
      { start: 35, dur: 5, text: "fourth" },
    ];
    expect(cleanAndMergeTranscript(cues)).toBe("[00:00] first second third\n\n[00:35] fourth");
  });

  it("drops empty cues after cleaning", () => {
    const cues = [
      { start: 0, dur: 5, text: "[Music]" },
      { start: 5, dur: 5, text: "hello" },
    ];
    expect(cleanAndMergeTranscript(cues)).toBe("[00:05] hello");
  });
});
