import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { stubHyphenationPattern } from "../../src/lib/vite-univer-hyphenation.ts";

/** The workspace's Univer render engine, found in the pnpm store (it is not a desktop dependency). */
function renderLibDir(): string {
  const store = fileURLToPath(new URL("../../../../node_modules/.pnpm", import.meta.url));
  const dir = readdirSync(store).find((d) => d.startsWith("@univerjs+engine-render@"));
  if (dir === undefined) throw new Error("@univerjs/engine-render is not installed");
  return join(store, dir, "node_modules/@univerjs/engine-render/lib");
}
const renderLib = renderLibDir();

describe("univer hyphenation stub", () => {
  it("stubs a real pattern module and keeps its named export", () => {
    const file = readdirSync(renderLib).find((f) => /^de-1901-.*\.js$/.test(f));
    expect(file).toBeDefined();
    const src = readFileSync(join(renderLib, file as string), "utf8");
    expect(src.length).toBeGreaterThan(100_000);
    const out = stubHyphenationPattern(src);
    expect(out).toContain("export { empty as De1901 }");
    expect(out?.length).toBeLessThan(200);
  });

  it("yields a pattern Univer's parsePattern can read, and matches no word", () => {
    const out = stubHyphenationPattern(
      "// src/components/docs/layout/hyphenation/patterns/hu.ts\nconst Hu = [];\n\nexport { Hu };",
    ) as string;
    const mod = new Function(`${out.replace(/export \{ empty as Hu \};/, "")}; return empty;`)();
    const [levelsTableStr, patternStr] = mod as [string, string];
    expect({ levelsTable: levelsTableStr.split(","), pattern: JSON.parse(patternStr) }).toEqual({
      levelsTable: [""],
      pattern: {},
    });
  });

  it("leaves the engine chunk and other modules alone", () => {
    expect(
      stubHyphenationPattern(
        "// src/components/docs/layout/hyphenation/patterns/en-us.ts\nconst EnUs = 1;\nexport { a, b };",
      ),
    ).toBeNull();
    expect(stubHyphenationPattern("const x = 1;\nexport { x };")).toBeNull();
  });
});
