import type { Plugin } from "vite";

/**
 * Univer line-breaks documents with per-language hyphenation patterns, each a lazy chunk of
 * 100-750 KB (79 languages, 4.6 MB in the renderer). Hyphenation is cosmetic and the app's
 * sheets and docs do not depend on it, so every language pattern except the preloaded
 * `en-us` becomes an empty pattern: a valid `[levels, tree]` pair that matches no word, which
 * Univer's `parsePattern` accepts and `hyphenate` answers with "no break points".
 */

const PATTERN_MODULE = /\/@univerjs\/engine-render\/lib\/[^/]+\.js$/;
const EXPORT = /export \{ (\w+) \};?\s*$/;

/** The stub source for a pattern module, or null when `code` is not a hyphenation pattern. */
export function stubHyphenationPattern(code: string): string | null {
  // A pattern module is one file per language that starts with its source-path comment; the
  // bundled `doc-skeleton` chunk mentions the same path but holds the engine itself.
  if (!/^\/\/ src\/components\/docs\/layout\/hyphenation\/patterns\//.test(code)) return null;
  const name = EXPORT.exec(code)?.[1];
  if (name === undefined) return null;
  return `const empty = ["", "{}"];\nexport { empty as ${name} };\n`;
}

export function univerHyphenation(): Plugin {
  return {
    name: "psyche:univer-hyphenation",
    apply: "build",
    enforce: "pre",
    transform(code, id) {
      if (!PATTERN_MODULE.test(id.split("?")[0] ?? id)) return null;
      const stub = stubHyphenationPattern(code);
      return stub === null ? null : { code: stub, map: null };
    },
  };
}
