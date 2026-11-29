import { createHash, randomBytes } from "node:crypto";
import { createReadStream, existsSync, realpathSync } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, sep } from "node:path";
import { restrictToOwner } from "@psyche/hostfs";
import { PsycheError } from "@psyche/protocol";
import { importWorkspaceOrt, type OrtModule } from "@psyche/search";
import { extractTgz } from "./safe-tar.ts";

/**
 * The ONNX runtime for built-in semantic search is not part of the app. It is `onnxruntime-node`
 * (a Node addon plus a 45 MB dylib, 43 MB of the installed psyched), and it is downloaded the
 * first time the owner turns built-in semantic search on, into
 * `$PSYCHE_HOME/runtimes/onnxruntime-node-<version>/`.
 *
 * What is trusted, and why:
 * - The two npm tarballs (`onnxruntime-node`, `onnxruntime-common`) are pinned by URL, SHA-256 and
 *   size below, and hashed while they stream to disk. The `onnxruntime-node` pin matches the
 *   sha512 `integrity` of `pnpm-lock.yaml`, so it is the very file the workspace installs.
 * - Only an allow-list of files is unpacked (`pick`), by a strict extractor (`safe-tar.ts`: no
 *   links, no `..`, no absolute paths, size caps), into a temporary folder.
 * - What was unpacked is then hashed against constants committed here: each native file, and a
 *   digest over every unpacked file of each package (the JS that will run too). Only then does the
 *   folder move into place with one rename.
 * - The same check runs again before the first load in every process. A folder that no longer
 *   matches is deleted and downloaded once more; if that fails too, loading fails with an error.
 * - What this does not stop: code already running as the owner can swap the files between that
 *   check and the load (the app bundle is no different: the owner can write it, and psyched has
 *   `disable-library-validation`). The folder is 0700 so other users cannot.
 */

export interface OnnxRuntimePackage {
  name: string;
  url: string;
  sha256: string;
  sizeBytes: number;
  /** Paths inside `package/` that are unpacked; everything else in the tarball is skipped. */
  pick: (rel: string) => boolean;
  /** Digest over the unpacked files (see `treeDigest`). */
  treeSha256: string;
}

export interface OnnxRuntimeSpec {
  /** Folder name under `runtimes/`. */
  id: string;
  platform: NodeJS.Platform;
  arch: string;
  packages: readonly OnnxRuntimePackage[];
  /** Committed hashes of the native files (relative to `node_modules/`). */
  native: Readonly<Record<string, string>>;
  /** The package whose `dist/index.js` is loaded. */
  main: string;
}

const REGISTRY = "https://registry.npmjs.org";
const NATIVE_DIR = "bin/napi-v6/darwin/arm64";

/** onnxruntime-node 1.31.1 for macOS on Apple silicon (1.31.1 ships no darwin/x64 binary). */
export const ONNX_RUNTIME_DARWIN_ARM64: OnnxRuntimeSpec = {
  id: "onnxruntime-node-1.31.1",
  platform: "darwin",
  arch: "arm64",
  main: "onnxruntime-node",
  packages: [
    {
      name: "onnxruntime-node",
      url: `${REGISTRY}/onnxruntime-node/-/onnxruntime-node-1.31.1.tgz`,
      sha256: "d7a3de2b1bba92614abc74af909cc0ba4f4dd5347735418794edeb58cfef2d22",
      sizeBytes: 115_391_311,
      // package.json, the four dist/*.js, the binding and the dylib it links (@rpath). The
      // versioned copy of the dylib (libonnxruntime.1.31.1.dylib, identical bytes) stays out.
      pick: (rel) =>
        rel === "package.json" ||
        /^dist\/[^/]+\.js$/.test(rel) ||
        rel === `${NATIVE_DIR}/onnxruntime_binding.node` ||
        rel === `${NATIVE_DIR}/libonnxruntime.1.dylib`,
      treeSha256: "15576d6ddb907eb73e33d82c4f41ee9ebe080cd62d0153d7f554cd03f9937412",
    },
    {
      name: "onnxruntime-common",
      url: `${REGISTRY}/onnxruntime-common/-/onnxruntime-common-1.31.1.tgz`,
      sha256: "967acac0c2a22122461e526aeda07305da7289d94f276920d8a6919483f07bfc",
      sizeBytes: 72_322,
      // The CommonJS build (its `main`) and the package.json files that mark it as CommonJS.
      pick: (rel) => rel === "package.json" || /^dist\/cjs\/(?:.+\.js|package\.json)$/.test(rel),
      treeSha256: "747d89bfb513ddb30c1dbe76b6c6d203211dec073fc2f1d6d05e4bd19907d1f6",
    },
  ],
  native: {
    [`onnxruntime-node/${NATIVE_DIR}/onnxruntime_binding.node`]:
      "95ab5698fbcb34d035ea98266156ad5a06b76d0ee739ea42d660df6901df390a",
    [`onnxruntime-node/${NATIVE_DIR}/libonnxruntime.1.dylib`]:
      "9a362365243b56da98a2ad65128a32d6f8066d1f39ce697e0fce997adf0586dc",
  },
};

export function onnxRuntimeSpec(platform: string, arch: string): OnnxRuntimeSpec | undefined {
  const s = ONNX_RUNTIME_DARWIN_ARM64;
  return s.platform === platform && s.arch === arch ? s : undefined;
}

/** SHA-256 over `<path>\0<sha256>\n` for every file, sorted by path. */
export function treeDigest(files: ReadonlyMap<string, string>): string {
  const h = createHash("sha256");
  for (const rel of [...files.keys()].sort()) h.update(`${rel}\0${files.get(rel)}\n`);
  return h.digest("hex");
}

function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("data", (b) => hash.update(b))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

/** Every file below `dir` as `rel path → sha256`; null if anything is not a plain file or folder. */
async function hashTree(dir: string): Promise<Map<string, string> | null> {
  const out = new Map<string, string>();
  const walk = async (rel: string): Promise<boolean> => {
    for (const name of await readdir(join(dir, rel))) {
      const r = rel === "" ? name : `${rel}/${name}`;
      const st = await lstat(join(dir, r));
      if (st.isDirectory()) {
        if (!(await walk(r))) return false;
      } else if (st.isFile()) {
        out.set(r, await sha256File(join(dir, r)));
      } else return false;
    }
    return true;
  };
  return (await walk("")) ? out : null;
}

export interface OnnxRuntimeOptions {
  /** `$PSYCHE_HOME`. */
  home: string;
  spec: OnnxRuntimeSpec;
  fetch?: typeof fetch;
}

export interface EnsureOptions {
  signal?: AbortSignal;
  /** Bytes downloaded of `totalBytes` (the runtime's own total). */
  onProgress?: (receivedBytes: number, totalBytes: number) => void;
}

const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
const STALE_TMP_MS = 60 * 60 * 1000;

export class OnnxRuntime {
  readonly spec: OnnxRuntimeSpec;
  readonly #home: string;
  readonly #fetch: typeof fetch;
  #inflight: Promise<string> | undefined;
  #loaded: Promise<OrtModule> | undefined;

  constructor(options: OnnxRuntimeOptions) {
    this.#home = options.home;
    this.spec = options.spec;
    this.#fetch = options.fetch ?? fetch;
    for (const p of options.spec.packages) {
      if (!p.url.startsWith("https://")) {
        throw new PsycheError("invalid_params", `runtime ${p.name} must download over https`);
      }
      if (!/^[0-9a-f]{64}$/.test(p.sha256)) {
        throw new PsycheError("invalid_params", `runtime ${p.name} needs a hex sha256`);
      }
    }
  }

  get runtimesDir(): string {
    return join(this.#home, "runtimes");
  }

  get dir(): string {
    return join(this.runtimesDir, this.spec.id);
  }

  /** Bytes of the tarballs, the total a download reports. */
  get downloadBytes(): number {
    return this.spec.packages.reduce((n, p) => n + p.sizeBytes, 0);
  }

  /** How many times a folder was hashed in this process (tests). */
  hashRuns = 0;
  /** The folder this process already verified; cleared by an install or repair. */
  #verified = false;

  /**
   * True when the installed folder matches every committed hash exactly. False means "missing or
   * different" (reinstall). Any other failure (EMFILE, EIO, EACCES) throws and changes nothing:
   * a good install is never deleted over a transient error. The installed folder is hashed once
   * per process; `fresh` hashes it again.
   */
  async verify(dir: string = this.dir, options: { fresh?: boolean } = {}): Promise<boolean> {
    const own = dir === this.dir;
    if (own && this.#verified && options.fresh !== true) return true;
    const ok = await this.#verifyTree(dir);
    if (own) this.#verified = ok;
    return ok;
  }

  async #verifyTree(dir: string): Promise<boolean> {
    this.hashRuns++;
    try {
      const tree = await hashTree(dir);
      if (tree === null) return false;
      const rest = new Map(tree);
      rest.delete("manifest.json");
      for (const [rel, want] of Object.entries(this.spec.native)) {
        if (rest.get(`node_modules/${rel}`) !== want) return false;
      }
      for (const p of this.spec.packages) {
        const prefix = `node_modules/${p.name}/`;
        const own = new Map<string, string>();
        for (const [rel, sha] of rest) {
          if (rel.startsWith(prefix)) {
            own.set(rel.slice(prefix.length), sha);
            rest.delete(rel);
          }
        }
        if (treeDigest(own) !== p.treeSha256) return false;
      }
      return rest.size === 0;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      throw err;
    }
  }

  /**
   * The runtime folder, verified. A folder that fails verification is deleted and downloaded once
   * more; a download that does not verify throws. Concurrent calls share one run.
   */
  ensure(options: EnsureOptions = {}): Promise<string> {
    this.#inflight ??= this.#ensure(options).finally(() => {
      this.#inflight = undefined;
    });
    return this.#inflight;
  }

  async #ensure(options: EnsureOptions): Promise<string> {
    if (await this.verify()) return this.dir;
    this.#verified = false;
    await rm(this.dir, { recursive: true, force: true });
    await this.#install(options);
    return this.dir;
  }

  /**
   * Loads the runtime from the verified folder (first call per process; later calls reuse it, the
   * library is in memory by then). With `download: false` a missing or changed folder throws
   * instead of being fetched (memory recall never downloads).
   */
  load(options: { download?: boolean } = {}): Promise<OrtModule> {
    this.#loaded ??= (async () => {
      if (options.download === false) {
        if (!(await this.verify())) {
          throw new PsycheError(
            "not_found",
            "the semantic search runtime is not installed or has changed; turn semantic search off and on again",
          );
        }
      } else await this.ensure();
      const pkg = join(this.dir, "node_modules", this.spec.main);
      // Resolved from the downloaded folder: onnxruntime-common is the sibling copy there, found
      // before any other node_modules folder up the tree.
      const req = createRequire(join(pkg, "package.json"));
      return req(join(pkg, "dist", "index.js")) as OrtModule;
    })().catch((err) => {
      this.#loaded = undefined;
      throw err;
    });
    return this.#loaded;
  }

  async #install(options: EnsureOptions): Promise<void> {
    const root = this.runtimesDir;
    await mkdir(root, { recursive: true, mode: 0o700 });
    if (process.platform === "win32") restrictToOwner(root);
    else await chmod(root, 0o700).catch(() => {});
    await this.#sweep(root);
    const tmp = join(root, `.tmp-${randomBytes(6).toString("hex")}`);
    await mkdir(tmp, { mode: 0o700 });
    try {
      const total = this.downloadBytes;
      let before = 0;
      const archives: string[] = [];
      for (const p of this.spec.packages) {
        const file = join(tmp, `${p.name}.tgz`);
        const offset = before;
        await this.#download(p, file, options.signal, (n) =>
          options.onProgress?.(offset + n, total),
        );
        archives.push(file);
        before += p.sizeBytes;
      }
      const stage = join(tmp, "stage");
      for (const [i, p] of this.spec.packages.entries()) {
        await extractTgz(
          archives[i] as string,
          join(stage, "node_modules", p.name),
          { pick: p.pick, maxFileBytes: MAX_FILE_BYTES, maxTotalBytes: MAX_TOTAL_BYTES },
          options.signal,
        );
      }
      if (!(await this.verify(stage))) {
        throw new PsycheError(
          "invalid_params",
          `the downloaded ${this.spec.id} does not match its pinned hashes`,
        );
      }
      await writeFile(
        join(stage, "manifest.json"),
        `${JSON.stringify({ id: this.spec.id, installedAt: new Date().toISOString() })}\n`,
        { mode: 0o600 },
      );
      // `verify` ignores manifest.json; the folder is final once it is renamed.
      this.#verified = false;
      await rm(this.dir, { recursive: true, force: true });
      await rename(stage, this.dir);
      this.#verified = true; // the stage was verified byte for byte and moved, not copied
      options.onProgress?.(total, total);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  /** Removes `.tmp-*` folders a crash left behind (older than an hour: another run may be live). */
  async #sweep(root: string): Promise<void> {
    for (const name of await readdir(root).catch(() => [] as string[])) {
      if (!name.startsWith(".tmp-")) continue;
      const st = await lstat(join(root, name)).catch(() => undefined);
      if (st !== undefined && Date.now() - st.mtimeMs > STALE_TMP_MS) {
        await rm(join(root, name), { recursive: true, force: true });
      }
    }
  }

  async #download(
    p: OnnxRuntimePackage,
    dest: string,
    signal: AbortSignal | undefined,
    onBytes: (n: number) => void,
  ): Promise<void> {
    const init: RequestInit = { redirect: "follow" };
    if (signal !== undefined) init.signal = signal;
    let res: Response;
    try {
      res = await this.#fetch(p.url, init);
    } catch (err) {
      if (signal?.aborted === true)
        throw new PsycheError("cancelled", `download of ${p.name} cancelled`);
      throw new PsycheError("unavailable", `download of ${p.name} failed`, {
        cause: err,
        retryable: true,
      });
    }
    if (!res.ok || res.body === null) {
      throw new PsycheError("unavailable", `download of ${p.name} failed: HTTP ${res.status}`, {
        retryable: res.status >= 500 || res.status === 429,
      });
    }
    const hash = createHash("sha256");
    const fh = await open(dest, "wx", 0o600);
    let received = 0;
    try {
      const reader = res.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > p.sizeBytes) {
          await reader.cancel();
          throw new PsycheError("invalid_params", `${p.name} is larger than its pinned size`);
        }
        hash.update(value);
        await fh.write(value);
        onBytes(received);
      }
    } catch (err) {
      if (signal?.aborted === true)
        throw new PsycheError("cancelled", `download of ${p.name} cancelled`);
      throw err;
    } finally {
      await fh.close();
    }
    const digest = hash.digest("hex");
    if (digest !== p.sha256 || received !== p.sizeBytes) {
      throw new PsycheError(
        "invalid_params",
        `checksum mismatch for ${p.name}: expected ${p.sha256} (${p.sizeBytes} B), got ${digest} (${received} B)`,
      );
    }
  }
}

/** Where a runtime comes from on this machine. */
export interface OrtProvider {
  /** Bytes `ensure` would download (0 when there is nothing to fetch). */
  pendingBytes(): Promise<number>;
  /** Makes the runtime available, downloading it if needed. */
  ensure(options?: EnsureOptions): Promise<void>;
  /** Present and verified without downloading anything. */
  ready(): Promise<boolean>;
  /** The loader to hand to `createOnnxEmbedder`. */
  loader(options?: { download?: boolean }): () => Promise<OrtModule>;
}

export interface OrtProviderOptions {
  home: string;
  platform?: string;
  arch?: string;
  /**
   * A checkout (not a packaged psyched): when no downloaded copy exists, the workspace's own
   * `onnxruntime-node` is used instead of a download. Only true when `workspaceOrtInCheckout()`
   * says the module resolves inside the repository checkout; anything else downloads.
   */
  workspaceFallback?: boolean;
  fetch?: typeof fetch;
  spec?: OnnxRuntimeSpec;
}

export function createOrtProvider(options: OrtProviderOptions): OrtProvider {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const spec = options.spec ?? onnxRuntimeSpec(platform, arch);
  if (spec === undefined) {
    if (platform === "darwin") {
      const fail = () => {
        throw new PsycheError(
          "unavailable",
          `built-in semantic search needs a Mac with Apple silicon (no runtime for ${arch}); use a local embedding model instead`,
        );
      };
      return {
        pendingBytes: async () => fail(),
        ensure: async () => fail(),
        ready: async () => false,
        loader: () => fail,
      };
    }
    // Linux and Windows bundles still ship onnxruntime-node.
    return {
      pendingBytes: async () => 0,
      ensure: async () => {},
      ready: async () => true,
      loader: () => importWorkspaceOrt,
    };
  }
  const runtime = new OnnxRuntime({
    home: options.home,
    spec,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  const useWorkspace = async () => options.workspaceFallback === true && !(await runtime.verify());
  return {
    async pendingBytes() {
      if ((await useWorkspace()) || (await runtime.verify())) return 0;
      return runtime.downloadBytes;
    },
    async ensure(o = {}) {
      if (await useWorkspace()) return;
      await runtime.ensure(o);
    },
    async ready() {
      return (await useWorkspace()) || (await runtime.verify());
    },
    loader(o = {}) {
      return async () => ((await useWorkspace()) ? importWorkspaceOrt() : runtime.load(o));
    },
  };
}

/**
 * True only when `onnxruntime-node`, resolved the way `@psyche/search` resolves it, is a file
 * inside the repository checkout that holds `@psyche/search` (found by walking up to
 * `pnpm-workspace.yaml`, paths compared after realpath). In a packaged psyched the search sources
 * are bundled and nothing resolves; a stray `node_modules` in a parent folder (`/Applications`,
 * `/`) resolves outside any checkout. Both fail closed to the verified download.
 */
export function workspaceOrtInCheckout(
  deps: { searchEntry?: () => string; resolveOrt?: (from: string) => string } = {},
): boolean {
  try {
    const entry = realpathSync(
      (deps.searchEntry ?? (() => createRequire(import.meta.url).resolve("@psyche/search")))(),
    );
    let root: string | undefined;
    for (let d = dirname(entry); ; d = dirname(d)) {
      if (existsSync(join(d, "pnpm-workspace.yaml"))) {
        root = d;
        break;
      }
      if (dirname(d) === d) break;
    }
    if (root === undefined) return false;
    const ort = realpathSync(
      (deps.resolveOrt ?? ((from) => createRequire(from).resolve("onnxruntime-node")))(entry),
    );
    return ort.startsWith(`${root}${sep}`);
  } catch {
    return false;
  }
}

const providers = new Map<string, OrtProvider>();

/** One provider per `$PSYCHE_HOME` in this process (search and memory recall share its loaded copy). */
export function ortProviderFor(home: string): OrtProvider {
  let p = providers.get(home);
  if (p === undefined) {
    p = createOrtProvider({ home, workspaceFallback: workspaceOrtInCheckout() });
    providers.set(home, p);
  }
  return p;
}
