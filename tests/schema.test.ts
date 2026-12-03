import { describe, it, expect } from "vitest";
import {
  GenerateRequestSchema,
  ParsedRequirementSchema,
  Summary5W1HSchema,
} from "../src/types";

describe("GenerateRequestSchema", () => {
  it("accepts a valid URL and defaults userRequirement to empty", () => {
    const r = GenerateRequestSchema.parse({ url: "https://www.youtube.com/watch?v=xRh2sVcNXQ8" });
    expect(r.userRequirement).toBe("");
  });

  it("rejects an invalid URL", () => {
    expect(() => GenerateRequestSchema.parse({ url: "not-a-url" })).toThrow();
  });

  it("rejects a requirement over 1000 chars", () => {
    expect(() =>
      GenerateRequestSchema.parse({
        url: "https://youtu.be/xRh2sVcNXQ8",
        userRequirement: "x".repeat(1001),
      }),
    ).toThrow();
  });
});

describe("Summary5W1HSchema", () => {
  it("accepts all six non-empty fields", () => {
    const s = Summary5W1HSchema.parse({
      who: "a",
      what: "b",
      when: "c",
      where: "d",
      why: "e",
      how: "f",
    });
    expect(s.who).toBe("a");
  });

  it("rejects empty fields", () => {
    expect(() =>
      Summary5W1HSchema.parse({
        who: "",
        what: "b",
        when: "c",
        where: "d",
        why: "e",
        how: "f",
      }),
    ).toThrow();
  });
});

describe("ParsedRequirementSchema", () => {
  it("validates a parsed requirement", () => {
    const p = ParsedRequirementSchema.parse({
      taskType: "t",
      style: "s",
      audience: "a",
      constraints: ["c1"],
    });
    expect(p.constraints).toEqual(["c1"]);
  });

  it("rejects non-array constraints", () => {
    expect(() =>
      ParsedRequirementSchema.parse({
        taskType: "t",
        style: "s",
        audience: "a",
        constraints: "nope",
      }),
    ).toThrow();
  });
});
