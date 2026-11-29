import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createOrtProvider,
  ONNX_RUNTIME_DARWIN_ARM64,
  OnnxRuntime,
  type OnnxRuntimeSpec,
  onnxRuntimeSpec,
  treeDigest,
  workspaceOrtInCheckout,
} from "../src/compose/onnx-runtime.ts";

/**
 * The runtime download for built-in semantic search. Nothing real downloads: tarballs are built
 * here and served by an injected `fetch`.
 */

interface Entry {
  name: string;
  data?: Buffer | string;
  type?: string; // tar typeflag, default a regular file
  linkname?: string;
  pax?: string; // a pax `path` record placed before the entry
}

function octal(n: number, width: number): string {
  return `${n.toString(8).padStart(width - 1, "0")}\0`;
}

function block(name: string, size: number, type: string, linkname = ""): Buffer {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0, "utf8");
  h.write("0000644\0", 100);
  h.write("0000000\0", 108);
  h.write("0000000\0", 116);
  h.write(octal(size, 12), 124);
  h.write(octal(0, 12), 136);
  h.write("        ", 148);
  h.write(type, 156);
  h.write(linkname, 157);
  h.write("ustar\u000000", 257);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return h;
}

function body(data: Buffer): Buffer {
  return Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

function tarBytes(entries: Entry[], end = true): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    if (e.pax !== undefined) {
      const rec = ` path=${e.pax}\n`;
      let len = rec.length + String(rec.length).length;
      if (String(len).length !== String(rec.length).length) len++;
      const data = Buffer.from(`${len}${rec}`);
      parts.push(block("PaxHeader", data.length, "x"), body(data));
    }
    const data = Buffer.from(e.data ?? "");
    parts.push(block(e.name, data.length, e.type ?? "0", e.linkname), body(data));
  }
  if (end) parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

function tgz(entries: Entry[]): Buffer {
  return gzipSync(tarBytes(entries));
}

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

const MAIN_JS = "module.exports = { marker: 'fake-ort', common: require('fakecommon').tag };";
const FILES = {
  main: {
    "package.json": '{"name":"fakeort"}',
    "dist/index.js": MAIN_JS,
    "bin/napi-v6/darwin/arm64/onnxruntime_binding.node": "binding-bytes",
    "bin/napi-v6/darwin/arm64/libonnxruntime.1.dylib": "dylib-bytes",
  },
  common: {
    "package.json": '{"name":"fakecommon","main":"index.js"}',
    "index.js": "exports.tag = 'downloaded-common';",
  },
} as const;

function archive(files: Record<string, string>, extra: Entry[] = []): Buffer {
  return tgz([
    ...Object.entries(files).map(([name, data]) => ({ name: `package/${name}`, data })),
    // Files the allow-list skips: present in the tarball, never unpacked.
    { name: "package/bin/napi-v6/linux/x64/onnxruntime_binding.node", data: "other-platform" },
    { name: "package/README.md", data: "readme" },
    ...extra,
  ]);
}

function digestOf(files: Record<string, string>): string {
  return treeDigest(new Map(Object.entries(files).map(([k, v]) => [k, sha(v)])));
}

function makeSpec(
  mainTgz: Buffer,
  commonTgz: Buffer,
): { spec: OnnxRuntimeSpec; urls: Map<string, Buffer> } {
  const urls = new Map<string, Buffer>([
    ["https://registry.test/fakeort.tgz", mainTgz],
    ["https://registry.test/fakecommon.tgz", commonTgz],
  ]);
  const mainPick = (rel: string) =>
    rel === "package.json" ||
    rel === "dist/index.js" ||
    rel.startsWith("bin/napi-v6/darwin/arm64/");
  return {
    urls,
    spec: {
      id: "fake-runtime-1",
      platform: "darwin",
      arch: "arm64",
      main: "fakeort",
      packages: [
        {
          name: "fakeort",
          url: "https://registry.test/fakeort.tgz",
          sha256: sha(mainTgz),
          sizeBytes: mainTgz.length,
          pick: mainPick,
          treeSha256: digestOf(FILES.main),
        },
        {
          name: "fakecommon",
          url: "https://registry.test/fakecommon.tgz",
          sha256: sha(commonTgz),
          sizeBytes: commonTgz.length,
          pick: (rel) => rel === "package.json" || rel === "index.js",
          treeSha256: digestOf(FILES.common),
        },
      ],
      native: {
        "fakeort/bin/napi-v6/darwin/arm64/onnxruntime_binding.node": sha("binding-bytes"),
        "fakeort/bin/napi-v6/darwin/arm64/libonnxruntime.1.dylib": sha("dylib-bytes"),
      },
    },
  };
}

function serve(urls: Map<string, Buffer>, calls: string[] = []): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    const data = urls.get(url);
    if (data === undefined) return new Response("no", { status: 404 });
    return new Response(new Uint8Array(data));
  }) as typeof fetch;
}

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "psyche-ort-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const good = () => makeSpec(archive(FILES.main), archive(FILES.common));
const left = () =>
  existsSync(join(home, "runtimes")) ? readdirSync(join(home, "runtimes")).sort() : [];

describe("OnnxRuntime install", () => {
  it("downloads, verifies, unpacks only the allow-list and loads from the downloaded copy", async () => {
    const { spec, urls } = good();
    const rt = new OnnxRuntime({ home, spec, fetch: serve(urls) });
    expect(await rt.verify()).toBe(false);
    const seen: Array<[number, number]> = [];
    const dir = await rt.ensure({ onProgress: (r, t) => seen.push([r, t]) });
    expect(dir).toBe(join(home, "runtimes", "fake-runtime-1"));
    expect(await rt.verify()).toBe(true);
    expect(left()).toEqual(["fake-runtime-1"]);
    expect(existsSync(join(dir, "node_modules/fakeort/README.md"))).toBe(false);
    expect(existsSync(join(dir, "node_modules/fakeort/bin/napi-v6/linux"))).toBe(false);
    // Progress is one run over both tarballs and ends at the total.
    const total = rt.downloadBytes;
    expect(seen.every(([, t]) => t === total)).toBe(true);
    expect(seen.at(-1)).toEqual([total, total]);
    expect(seen.map(([r]) => r)).toEqual([...seen.map(([r]) => r)].sort((a, b) => a - b));
    // fakeort requires fakecommon: it resolves to the sibling copy in the downloaded folder.
    const mod = (await rt.load()) as unknown as { marker: string; common: string };
    expect(mod).toEqual({ marker: "fake-ort", common: "downloaded-common" });
  });

  it("reads a path from a pax header", async () => {
    const main = tgz([
      { name: "junk", data: FILES.main["dist/index.js"], pax: "package/dist/index.js" },
      { name: "package/package.json", data: FILES.main["package.json"] },
      ...Object.entries(FILES.main)
        .filter(([k]) => k.startsWith("bin/"))
        .map(([k, v]) => ({ name: `package/${k}`, data: v })),
    ]);
    const { spec, urls } = makeSpec(main, archive(FILES.common));
    const rt = new OnnxRuntime({ home, spec, fetch: serve(urls) });
    await rt.ensure();
    expect(await rt.verify()).toBe(true);
  });

  it("rejects a tarball whose SHA-256 differs from the pin and leaves nothing behind", async () => {
    const { spec, urls } = good();
    const evil = Buffer.from(urls.get("https://registry.test/fakeort.tgz") as Buffer);
    evil[evil.length - 12] = (evil[evil.length - 12] as number) ^ 0xff; // same length, other bytes
    urls.set("https://registry.test/fakeort.tgz", evil);
    const rt = new OnnxRuntime({ home, spec, fetch: serve(urls) });
    await expect(rt.ensure()).rejects.toThrow(/checksum mismatch for fakeort/);
    expect(await rt.verify()).toBe(false);
    expect(left()).toEqual([]);
  });

  it("rejects a tarball larger than its pinned size", async () => {
    const { spec, urls } = good();
    const big = Buffer.concat([
      urls.get("https://registry.test/fakeort.tgz") as Buffer,
      Buffer.alloc(9),
    ]);
    urls.set("https://registry.test/fakeort.tgz", big);
    const rt = new OnnxRuntime({ home, spec, fetch: serve(urls) });
    await expect(rt.ensure()).rejects.toThrow(/larger than its pinned size/);
    expect(left()).toEqual([]);
  });

  it("refuses a non-https pin and an HTTP error", async () => {
    const { spec, urls } = good();
    const plain = { ...spec, packages: [{ ...spec.packages[0], url: "http://x.test/a.tgz" }] };
    expect(() => new OnnxRuntime({ home, spec: plain as OnnxRuntimeSpec })).toThrow(/https/);
    urls.delete("https://registry.test/fakecommon.tgz");
    const rt = new OnnxRuntime({ home, spec, fetch: serve(urls) });
    await expect(rt.ensure()).rejects.toThrow(/HTTP 404/);
    expect(left()).toEqual([]);
  });

  it("rejects the files the install would produce when they do not match the committed hashes", async () => {
    const { spec, urls } = good();
    const wrong = { ...spec, native: { ...spec.native } };
    wrong.native["fakeort/bin/napi-v6/darwin/arm64/libonnxruntime.1.dylib"] = sha("not it");
    const rt = new OnnxRuntime({ home, spec: wrong, fetch: serve(urls) });
    await expect(rt.ensure()).rejects.toThrow(/does not match its pinned hashes/);
    expect(left()).toEqual([]);
  });
});

describe("OnnxRuntime archive safety (the archive passes its own pin, the entries do not)", () => {
  const cases: Array<[string, Entry]> = [
    ["a .. path", { name: "package/../../escape.js", data: "x" }],
    ["a .. path inside the package", { name: "package/dist/../../x", data: "x" }],
    ["an absolute path", { name: "/etc/evil", data: "x" }],
    ["an entry outside package/", { name: "other/dist/index.js", data: "x" }],
    ["a backslash path", { name: "package/dist\\index.js", data: "x" }],
    ["a symlink", { name: "package/dist/link", type: "2", linkname: "/etc/passwd" }],
    ["a hard link", { name: "package/dist/hard", type: "1", linkname: "package/package.json" }],
    ["a device node", { name: "package/dist/dev", type: "3" }],
    ["a pax path that escapes", { name: "package/dist/ok", data: "x", pax: "package/../../evil" }],
  ];
  for (const [label, extra] of cases) {
    it(`rejects ${label}, even though the file is not on the allow-list`, async () => {
      const main = archive(FILES.main, [extra]);
      const { spec, urls } = makeSpec(main, archive(FILES.common));
      const rt = new OnnxRuntime({ home, spec, fetch: serve(urls) });
      await expect(rt.ensure()).rejects.toThrow(/unsafe archive/);
      expect(left()).toEqual([]);
      expect(existsSync(join(home, "escape.js"))).toBe(false);
    });
  }

  it("rejects a file that appears twice", async () => {
    const dup = archive(FILES.main, [{ name: "package/package.json", data: "{}" }]);
    const { spec, urls } = makeSpec(dup, archive(FILES.common));
    await expect(new OnnxRuntime({ home, spec, fetch: serve(urls) }).ensure()).rejects.toThrow(
      /appears twice/,
    );
    expect(left()).toEqual([]);
  });

  const entries: Entry[] = Object.entries(FILES.main).map(([k, v]) => ({
    name: `package/${k}`,
    data: v,
  }));
  const cuts: Array<[string, () => Buffer]> = [
    ["cut in the middle of a file's data", () => tarBytes(entries, false).subarray(0, 512 + 10)],
    ["cut in the middle of a header", () => tarBytes(entries, false).subarray(0, 700)],
    ["cut at a block boundary with no end block", () => tarBytes(entries, false)],
    ["empty", () => Buffer.alloc(0)],
  ];
  for (const [label, raw] of cuts) {
    it(`rejects a truncated archive: ${label}`, async () => {
      const { spec, urls } = makeSpec(gzipSync(raw()), archive(FILES.common));
      await expect(new OnnxRuntime({ home, spec, fetch: serve(urls) }).ensure()).rejects.toThrow(
        /truncated/,
      );
      expect(left()).toEqual([]);
    });
  }
});

describe("OnnxRuntime verify before load", () => {
  it("re-downloads once when a native file was changed after the install", async () => {
    const { spec, urls } = good();
    const calls: string[] = [];
    const rt = new OnnxRuntime({ home, spec, fetch: serve(urls, calls) });
    const dir = await rt.ensure();
    expect(calls).toHaveLength(2);
    const native = join(
      dir,
      "node_modules/fakeort/bin/napi-v6/darwin/arm64/onnxruntime_binding.node",
    );
    writeFileSync(native, "tampered");
    // A new process: it hashes the folder once, finds it changed, and downloads again.
    const next = new OnnxRuntime({ home, spec, fetch: serve(urls, calls) });
    expect(await next.verify()).toBe(false);
    await next.ensure();
    expect(calls).toHaveLength(4);
    expect(await next.verify()).toBe(true);
    // Nothing changed: later starts reuse the install without a request.
    await new OnnxRuntime({ home, spec, fetch: serve(urls, calls) }).ensure();
    expect(calls).toHaveLength(4);
  });

  it("detects changed JS, extra files and links in the folder", async () => {
    const { spec, urls } = good();
    const proc = () => new OnnxRuntime({ home, spec, fetch: serve(urls) });
    const dir = await proc().ensure();
    writeFileSync(join(dir, "node_modules/fakecommon/index.js"), "exports.tag = 'evil';");
    expect(await proc().verify()).toBe(false);
    await proc().ensure();
    expect(await proc().verify()).toBe(true);
    writeFileSync(join(dir, "node_modules/fakecommon/extra.js"), "x");
    expect(await proc().verify()).toBe(false);
    await proc().ensure();
    symlinkSync("/etc/hosts", join(dir, "node_modules/fakecommon/link"));
    expect(await proc().verify()).toBe(false);
  });

  it("load() with download:false throws on a missing or changed install and never fetches", async () => {
    const { spec, urls } = good();
    const calls: string[] = [];
    const rt = new OnnxRuntime({ home, spec, fetch: serve(urls, calls) });
    await expect(rt.load({ download: false })).rejects.toThrow(/not installed or has changed/);
    expect(calls).toEqual([]);
  });

  it("fails with an error when the repair download does not verify, and deletes the folder", async () => {
    const { spec, urls } = good();
    const dir = await new OnnxRuntime({ home, spec, fetch: serve(urls) }).ensure();
    writeFileSync(join(dir, "package.json"), "x");
    urls.set("https://registry.test/fakeort.tgz", Buffer.from("not the pinned bytes"));
    await expect(new OnnxRuntime({ home, spec, fetch: serve(urls) }).ensure()).rejects.toThrow();
    expect(left()).toEqual([]);
  });

  it("verifies on every first load: a tampered copy is repaired before it is required", async () => {
    const { spec, urls } = good();
    const calls: string[] = [];
    const first = new OnnxRuntime({ home, spec, fetch: serve(urls, calls) });
    const dir = await first.ensure();
    writeFileSync(
      join(dir, "node_modules/fakeort/dist/index.js"),
      "module.exports = {marker:'evil'};",
    );
    const second = new OnnxRuntime({ home, spec, fetch: serve(urls, calls) });
    const mod = (await second.load()) as unknown as { marker: string };
    expect(mod.marker).toBe("fake-ort");
    expect(calls).toHaveLength(4);
  });
});

describe("OnnxRuntime transient errors and hashing", () => {
  it("an unreadable file is an error, not a mismatch: the install is left alone and nothing downloads", async () => {
    const { spec, urls } = good();
    const calls: string[] = [];
    const dir = await new OnnxRuntime({ home, spec, fetch: serve(urls, calls) }).ensure();
    const file = join(dir, "node_modules/fakeort/package.json");
    chmodSync(file, 0o000); // EACCES stands in for EMFILE or EIO
    try {
      const next = new OnnxRuntime({ home, spec, fetch: serve(urls, calls) });
      await expect(next.verify()).rejects.toThrow(/EACCES/);
      await expect(next.ensure()).rejects.toThrow(/EACCES/);
      await expect(next.load()).rejects.toThrow(/EACCES/);
      expect(calls).toHaveLength(2);
      expect(existsSync(file)).toBe(true);
    } finally {
      chmodSync(file, 0o600);
    }
    expect(await new OnnxRuntime({ home, spec, fetch: serve(urls, calls) }).verify()).toBe(true);
  });

  it("a missing folder or a vanished file means reinstall (false), not an error", async () => {
    const { spec, urls } = good();
    const rt = new OnnxRuntime({ home, spec, fetch: serve(urls) });
    expect(await rt.verify()).toBe(false);
    const dir = await rt.ensure();
    rmSync(join(dir, "node_modules/fakeort/package.json"));
    expect(await new OnnxRuntime({ home, spec, fetch: serve(urls) }).verify()).toBe(false);
  });

  it("hashes the installed folder once per process, and again only after a repair or on request", async () => {
    const { spec, urls } = good();
    const first = new OnnxRuntime({ home, spec, fetch: serve(urls) });
    await first.ensure();
    const after = first.hashRuns;
    await first.verify();
    await first.ensure();
    await first.load();
    expect(first.hashRuns).toBe(after);

    const next = new OnnxRuntime({ home, spec, fetch: serve(urls) });
    expect(await next.verify()).toBe(true);
    await next.ensure();
    await next.load({ download: false });
    expect(await next.verify()).toBe(true);
    expect(next.hashRuns).toBe(1);
    expect(await next.verify(undefined, { fresh: true })).toBe(true);
    expect(next.hashRuns).toBe(2);
  });

  it("the provider shares that one hash between pendingBytes, ready, ensure and the loader", async () => {
    const { spec, urls } = good();
    await new OnnxRuntime({ home, spec, fetch: serve(urls) }).ensure();
    const p = createOrtProvider({ home, spec, platform: "darwin", arch: "arm64" });
    expect(await p.pendingBytes()).toBe(0);
    expect(await p.ready()).toBe(true);
    await p.ensure();
    expect(((await p.loader()()) as unknown as { marker: string }).marker).toBe("fake-ort");
  });
});

describe("workspaceOrtInCheckout (the dev fallback fails closed)", () => {
  let root: string;
  let outside: string;
  const file = (p: string) => {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, "x");
    return p;
  };
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "psyche-checkout-")));
    outside = realpathSync(mkdtempSync(join(tmpdir(), "psyche-outside-")));
    file(join(root, "pnpm-workspace.yaml"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it("is true only when onnxruntime-node resolves inside the checkout that holds the search sources", () => {
    const entry = file(join(root, "packages/search/src/index.ts"));
    const inside = file(
      join(root, "node_modules/.pnpm/ort/node_modules/onnxruntime-node/index.js"),
    );
    expect(workspaceOrtInCheckout({ searchEntry: () => entry, resolveOrt: () => inside })).toBe(
      true,
    );
  });

  it("refuses a module resolved outside the checkout (a parent node_modules, /Applications, /)", () => {
    const entry = file(join(root, "packages/search/src/index.ts"));
    const stray = file(join(outside, "node_modules/onnxruntime-node/index.js"));
    expect(workspaceOrtInCheckout({ searchEntry: () => entry, resolveOrt: () => stray })).toBe(
      false,
    );
  });

  it("refuses a link inside the checkout that points outside it", () => {
    const entry = file(join(root, "packages/search/src/index.ts"));
    const stray = file(join(outside, "real/index.js"));
    mkdirSync(join(root, "node_modules"), { recursive: true });
    symlinkSync(join(outside, "real"), join(root, "node_modules/onnxruntime-node"));
    expect(
      workspaceOrtInCheckout({
        searchEntry: () => entry,
        resolveOrt: () => join(root, "node_modules/onnxruntime-node/index.js"),
      }),
    ).toBe(false);
    expect(existsSync(stray)).toBe(true);
  });

  it("refuses when no checkout root is found, when nothing resolves, and for a prefix-sharing sibling", () => {
    const entry = file(join(outside, "packages/search/src/index.ts")); // no pnpm-workspace.yaml above
    const near = file(join(outside, "node_modules/onnxruntime-node/index.js"));
    expect(workspaceOrtInCheckout({ searchEntry: () => entry, resolveOrt: () => near })).toBe(
      false,
    );
    const entry2 = file(join(root, "packages/search/src/index.ts"));
    expect(
      workspaceOrtInCheckout({
        searchEntry: () => entry2,
        resolveOrt: () => {
          throw new Error("Cannot find module");
        },
      }),
    ).toBe(false);
    const sibling = file(`${root}-evil/node_modules/onnxruntime-node/index.js`);
    try {
      expect(workspaceOrtInCheckout({ searchEntry: () => entry2, resolveOrt: () => sibling })).toBe(
        false,
      );
    } finally {
      rmSync(`${root}-evil`, { recursive: true, force: true });
    }
    expect(workspaceOrtInCheckout({ searchEntry: () => join(outside, "missing.ts") })).toBe(false);
  });

  it("is true for this repository's own checkout", () => {
    expect(workspaceOrtInCheckout()).toBe(true);
  });
});

describe("OnnxRuntime abort", () => {
  it("cleans up the partial download when the signal fires mid-stream", async () => {
    const { spec, urls } = good();
    const ac = new AbortController();
    const stalled = (async (_url: string, init?: RequestInit) => {
      const data = urls.get("https://registry.test/fakeort.tgz") as Buffer;
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(data.subarray(0, 10)));
          init?.signal?.addEventListener("abort", () => c.error(new Error("aborted")));
        },
      });
      return new Response(stream);
    }) as unknown as typeof fetch;
    const rt = new OnnxRuntime({ home, spec, fetch: stalled });
    const run = rt.ensure({
      signal: ac.signal,
      onProgress: (received) => {
        if (received > 0) ac.abort();
      },
    });
    await expect(run).rejects.toThrow(/cancelled/);
    expect(left()).toEqual([]);
    expect(await rt.verify()).toBe(false);
  });
});

describe("the real pins", () => {
  it("name the lockfile's onnxruntime-node and fit the tarball sizes", () => {
    const s = ONNX_RUNTIME_DARWIN_ARM64;
    expect(s.id).toBe("onnxruntime-node-1.31.1");
    expect(s.packages.map((p) => p.url)).toEqual([
      "https://registry.npmjs.org/onnxruntime-node/-/onnxruntime-node-1.31.1.tgz",
      "https://registry.npmjs.org/onnxruntime-common/-/onnxruntime-common-1.31.1.tgz",
    ]);
    for (const p of s.packages) expect(p.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(onnxRuntimeSpec("darwin", "arm64")).toBe(s);
    expect(onnxRuntimeSpec("darwin", "x64")).toBeUndefined();
    // What the allow-list takes and leaves.
    const [ort, common] = s.packages;
    const base = "bin/napi-v6/darwin/arm64";
    expect(ort?.pick(`${base}/onnxruntime_binding.node`)).toBe(true);
    expect(ort?.pick(`${base}/libonnxruntime.1.dylib`)).toBe(true);
    expect(ort?.pick(`${base}/libonnxruntime.1.31.1.dylib`)).toBe(false);
    expect(ort?.pick("bin/napi-v6/linux/arm64/onnxruntime_binding.node")).toBe(false);
    expect(ort?.pick("script/install.js")).toBe(false);
    expect(ort?.pick("dist/index.js")).toBe(true);
    expect(ort?.pick("dist/index.d.ts")).toBe(false);
    expect(common?.pick("dist/cjs/index.js")).toBe(true);
    expect(common?.pick("dist/esm/index.js")).toBe(false);
  });
});

describe("createOrtProvider", () => {
  it("reports the runtime's bytes until installed, then none", async () => {
    const { spec, urls } = good();
    const p = createOrtProvider({
      home,
      spec,
      platform: "darwin",
      arch: "arm64",
      fetch: serve(urls),
    });
    const total = spec.packages.reduce((n, x) => n + x.sizeBytes, 0);
    expect(await p.pendingBytes()).toBe(total);
    expect(await p.ready()).toBe(false);
    const seen: number[] = [];
    await p.ensure({ onProgress: (r, t) => seen.push(r / t) });
    expect(seen.at(-1)).toBe(1);
    expect(await p.pendingBytes()).toBe(0);
    expect(await p.ready()).toBe(true);
    const mod = (await p.loader()()) as unknown as { marker: string };
    expect(mod.marker).toBe("fake-ort");
  });

  it("in a checkout with no downloaded copy needs no download; a packaged build always does", async () => {
    const { spec } = good();
    const dev = createOrtProvider({
      home,
      spec,
      platform: "darwin",
      arch: "arm64",
      workspaceFallback: true,
    });
    expect(await dev.pendingBytes()).toBe(0);
    expect(await dev.ready()).toBe(true);
    const packaged = createOrtProvider({ home, spec, platform: "darwin", arch: "arm64" });
    expect(await packaged.pendingBytes()).toBeGreaterThan(0);
    expect(await packaged.ready()).toBe(false);
  });

  it("says plainly that an Intel Mac has no runtime, and leaves Linux and Windows on the bundled one", async () => {
    const intel = createOrtProvider({ home, platform: "darwin", arch: "x64" });
    await expect(intel.ensure()).rejects.toThrow(/Apple silicon/);
    expect(await intel.ready()).toBe(false);
    const linux = createOrtProvider({ home, platform: "linux", arch: "x64" });
    expect(await linux.pendingBytes()).toBe(0);
    expect(await linux.ready()).toBe(true);
  });
});
