import { describe, expect, it } from "vitest";
import { highlightTokens, languageFor } from "../src/core/code.ts";

describe("code highlighting", () => {
  it("maps file names to languages", () => {
    expect(languageFor("src/main.ts")).toBe("typescript");
    expect(languageFor("Dockerfile")).toBe("dockerfile");
    expect(languageFor("notes.txt")).toBe("text");
  });

  it("returns colored tokens with source offsets", async () => {
    const code = "const x = 1;\n// note\n";
    const tokens = await highlightTokens(code, "typescript");
    expect(tokens.length).toBeGreaterThan(3);
    const kw = tokens.find((t) => code.slice(t.from, t.to) === "const");
    expect(kw?.color).toMatch(/^#/);
    const comment = tokens.find((t) => code.slice(t.from, t.to).includes("note"));
    expect(comment).toBeDefined();
    expect(await highlightTokens(code, "text")).toEqual([]);
    expect(await highlightTokens(code, "no-such-lang")).toEqual([]);
  });
});

describe("code languages", () => {
  it("has a grammar loader for every language a file maps to", async () => {
    const { CODE_LANGS } = await import("../src/core/code.ts");
    const exts = ["ts", "py", "rs", "sh", "vue", "mdx", "yml", "kt", "dockerfile", "jsonl"];
    for (const ext of exts) {
      const lang = languageFor(`a.${ext}`);
      expect(CODE_LANGS[lang], `${ext} -> ${lang}`).toBeDefined();
    }
    expect(CODE_LANGS.text).toBeUndefined();
  });

  it("highlights a language with embedded grammars (vue)", async () => {
    const code = "<template><div>{{ a }}</div></template>\n<script>export default {}</script>\n";
    const tokens = await highlightTokens(code, "vue", "dark");
    expect(tokens.some((t) => t.color !== undefined)).toBe(true);
  });
});
