// Builds the self-contained Gateway bundle for Psyche.app (docs/archive/status/s22.md "Packaging layout").
//
//   node deploy/scripts/build-psyched.mjs [--arch arm64|x64] [--out <dir>] [--smoke]
//        (on Linux: the bundle the psyche-server package ships, deploy/linux-server/build.mjs)
//   node deploy/scripts/build-psyched.mjs --smoke-only [--out <dir>]     smoke an already built bundle
//
// Output: apps/gateway/dist-bin/<darwin|win32|linux>-<arch>/psyched/ (the host's platform; on
// Windows win32-bundle.mjs says what differs: node.exe, .cmd launchers, the Task Scheduler template
// and a flat node_modules without links. On Linux: the linux-<arch> Node build, ELF addons, the
// compile cache under $XDG_CACHE_HOME (else ~/.cache), no service template (the server package
// ships the systemd units) and "platform": "linux" in build-info.json)
//   psyched, psyche            /bin/sh launchers (no PATH needed): runtime/node + app/apps/*/dist/main.mjs
//   runtime/node               the official Node build of the version deploy/scripts/node-pins.mjs pins,
//                              SHA-256 checked against nodejs.org's SHASUMS256.txt
//   app/                       the Gateway and the CLI bundled by esbuild (apps/gateway/dist/main.mjs,
//                              extract-worker.mjs, apps/cli/dist/main.mjs; bundle-gateway.mjs), the
//                              files that sit next to the code (migrations, templates, skills; found through @psyche/assets) and node_modules with only
//                              the packages that cannot be bundled (native addons, pdf.js, playwright)
//   com.psyche.gateway.plist.template   LaunchAgent with {{PSYCHED}} and {{PSYCHE_HOME}}
//   build-info.json            {version, build, commit, node, arch, builtAt, bytes}
//
// The bundle's size is held to deploy/size-budget.json (psychedMB, psychedWin32MB,
// psychedLinuxMB); the build fails above it.
//
// Native addons (better-sqlite3, node-pty, sqlite-vec, …) are installed for the host by pnpm, so
// build each arch on a host of that arch (the release workflow uses an Intel runner for x64); the
// script checks every .node file's architecture and refuses a mismatch. The build fails when the
// bundled skills folder (app/skills) is missing or a skill has no SKILL.md (#506). --smoke starts
// the built psyched with only PSYCHE_HOME set and waits for /healthz, runs `psyched --bundle-check`
// (migrations on a fresh database, templates, skills, a PDF through the extraction
// worker) and loads the external packages, all with the bundle's own runtime.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { builtinModules } from "node:module";
import { homedir, arch as hostArch, platform, tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bundleGateway, discardSources, EXTERNAL } from "./bundle-gateway.mjs";
import { findPins } from "./node-pins.mjs";
import {
  depNames,
  prunePnpmStore,
  removeAllDanglingLinks,
  removeDanglingLinks,
} from "./pnpm-store.mjs";
import { prunePackageWaste } from "./prune-package-waste.mjs";
import { checkBudget, treeSize } from "./size-budget.mjs";
import {
  checkAddonsWin32,
  findLinks,
  hoistPnpmLayout,
  longestPath,
  minimalWinEnv,
  nodeRuntimeWin32,
  PSYCHE_CMD,
  PSYCHED_CMD,
  psychedNodeArgs,
} from "./win32-bundle.mjs";

const ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");

/** Dirs of the exported tree the runtime never reads (the Dockerfile's deps stage drops the same). */
const PRUNE = [
  "apps/desktop",
  "apps/mac-helper",
  "apps/win-helper",
  "apps/linux-helper",
  "apps/site",
  "docs",
  "tests",
  ".changeset",
  ".github",
  "deploy/homebrew",
  "deploy/macos",
  "deploy/windows",
  "deploy/linux",
  "deploy/linux-server",
  "deploy/scripts",
];

const IS_WIN = platform() === "win32";
const CROSS = process.env.PSYCHE_CROSS_ARCH === "1";

/** pnpm is pnpm.cmd on Windows, which Node starts only through a shell. */
function pnpm(args, opts = {}) {
  run("pnpm", args, { ...opts, ...(IS_WIN ? { shell: true } : {}) });
}

/** The workspace packages psyched and the CLI start from; their workspace closure ships. */
const ENTRY_WORKSPACES = ["apps/gateway", "apps/cli"];

/**
 * Workspace packages the Gateway uses only a server-side corner of. Just these sources ship, and
 * only these dependencies are followed: `@psyche/viewers` would otherwise install the whole viewer
 * UI (Univer, Sandpack, CodeMirror, React, …), about 600 MB that psyched never loads
 * (docs/archive/reports/v1-bundle-size.md).
 */
export const SERVER_SUBSETS = {
  "@psyche/viewers": {
    // Document artifacts (#997) import, export and write back docx/xlsx/pptx/pdf on the server.
    deps: ["@psyche/protocol", "mammoth", "jszip", "xlsx", "docx", "pptxgenjs", "@cantoo/pdf-lib"],
    src: [
      "src/core/convert.ts",
      "src/core/detect.ts",
      "src/core/registry.ts",
      "src/core/docx.ts",
      "src/core/env.ts",
      "src/core/libs.ts",
      "src/core/artifact.ts",
      "src/core/generate/chart.ts",
      "src/core/generate/docx.ts",
      "src/core/generate/html.ts",
      "src/core/generate/index.ts",
      "src/core/generate/markdown.ts",
      "src/core/generate/model.ts",
      "src/core/generate/pdf.ts",
      "src/core/generate/pptx.ts",
      "src/core/generate/xlsx.ts",
    ],
  },
};

/**
 * Packages psyched never loads at run time. `@napi-rs/canvas` is pdf.js's optional renderer (text
 * extraction never renders). `adm-zip` and `global-agent` are onnxruntime-node's install-script
 * dependencies (script/install.js unpacks the binary; dist/ never requires them; Linux and Windows
 * bundles still ship onnxruntime-node). `node-addon-api`
 * is the C++ header package better-sqlite3 and node-pty compile against; both ship prebuilt
 * addons, so nothing loads it. Dropping one stops the pnpm walk at its edge (prunePnpmStore).
 */
export const DROP_PACKAGES = ["@napi-rs/canvas", "adm-zip", "global-agent", "node-addon-api"];

/**
 * Not shipped in the macOS bundle: the Gateway downloads, verifies and loads them the first time
 * the owner turns built-in semantic search on (apps/gateway/src/compose/onnx-runtime.ts). That is
 * 43 MB of the installed psyched. They stay external for esbuild (a dynamic import of
 * `onnxruntime-node` in packages/search is the checkout's fallback and is never reached in a
 * packaged build) but no store entry, link or file of them is kept. Linux and Windows bundles
 * still ship them.
 */
export const RUNTIME_DOWNLOADS = ["onnxruntime-node", "onnxruntime-common"];

/** Files in node_modules the runtime never reads. */
const DEAD_FILE = /\.(map|d\.ts|d\.mts|d\.cts)$/;

function run(cmd, args, opts = {}) {
  execFileSync(cmd, args, { stdio: "inherit", ...opts });
}

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** The Node version every base image is pinned to: one version for the whole release. */
export function pinnedNodeVersion(root = ROOT) {
  const pins = findPins(readFileSync(join(root, "deploy/Dockerfile"), "utf8"));
  const v = pins[0]?.version;
  if (!v || !/^\d+\.\d+\.\d+$/.test(v)) throw new Error("deploy/Dockerfile has no exact Node pin");
  return v;
}

/**
 * node-v<ver>-<darwin|linux>-<arch>/bin/node, downloaded once into a cache and checked against
 * SHASUMS256.
 */
async function nodeRuntime(version, arch, plat = "darwin") {
  const cache = join(
    process.env.XDG_CACHE_HOME ??
      (plat === "linux" ? join(homedir(), ".cache") : join(homedir(), "Library", "Caches")),
    "psyche-build",
    "node",
  );
  mkdirSync(cache, { recursive: true });
  const name = `node-v${version}-${plat}-${arch}.tar.gz`;
  const tarball = join(cache, name);
  const base = `https://nodejs.org/dist/v${version}/`;
  const sums = await (await fetch(`${base}SHASUMS256.txt`)).text();
  const expected = new RegExp(`^([0-9a-f]{64})\\s+${name.replace(/\./g, "\\.")}$`, "m").exec(
    sums,
  )?.[1];
  if (!expected) throw new Error(`SHASUMS256.txt has no ${name}`);
  if (!existsSync(tarball) || sha256(tarball) !== expected) {
    const res = await fetch(`${base}${name}`);
    if (!res.ok) throw new Error(`GET ${name}: ${res.status}`);
    writeFileSync(tarball, Buffer.from(await res.arrayBuffer()));
  }
  if (sha256(tarball) !== expected) throw new Error(`${name}: SHA-256 does not match nodejs.org`);
  const dir = mkdtempSync(join(tmpdir(), "psyche-node-"));
  run("tar", ["-xzf", tarball, "-C", dir, `node-v${version}-${plat}-${arch}/bin/node`]);
  return {
    node: join(dir, `node-v${version}-${plat}-${arch}`, "bin", "node"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Every real file once: symlinks (pnpm's node_modules layout) are never followed. */
function walk(dir, visit, onDir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      if (onDir?.(p, name) === false) continue;
      walk(p, visit, onDir);
    } else visit(p, st);
  }
}

const PLATFORM_TOKEN = /(darwin|linux|linuxmusl|win32|android|freebsd|openbsd|sunos|aix)-/;

const PLATFORM_DIRS = new Set(["darwin", "linux", "win32", "android", "freebsd", "openbsd"]);

/**
 * Packages ship prebuilt addons for every platform (`prebuilds/linux-x64.node`, …). Keep only
 * this bundle's `<platform>-<arch>` (darwin unless given): the rest is dead weight that would also
 * have to be signed. onnxruntime-node (on-device search embeddings; Linux and Windows bundles only,
 * macOS downloads it on first use) lays them out as `bin/napi-v6/<platform>/<arch>/` (~300 MB for
 * all of them): only `<platform>/<arch>` stays.
 */
export function pruneForeignPrebuilds(appDir, arch, plat = "darwin") {
  let removed = 0;
  walk(
    appDir,
    () => {},
    (p, name) => {
      if (/^napi-v\d+$/.test(name)) {
        for (const platformDir of readdirSync(p)) {
          if (!PLATFORM_DIRS.has(platformDir)) continue;
          if (platformDir !== plat) {
            rmSync(join(p, platformDir), { recursive: true, force: true });
            removed++;
            continue;
          }
          for (const a of readdirSync(join(p, platformDir))) {
            if (a !== arch) {
              rmSync(join(p, platformDir, a), { recursive: true, force: true });
              removed++;
            }
          }
        }
        return true;
      }
      if (name !== "prebuilds") return true;
      for (const entry of readdirSync(p)) {
        if (PLATFORM_TOKEN.test(entry) && !entry.startsWith(`${plat}-${arch}`)) {
          rmSync(join(p, entry), { recursive: true, force: true });
          removed++;
        }
      }
      return true;
    },
  );
  return removed;
}

/** What `file -b` says for an addon built for `arch`: Mach-O on macOS, ELF on Linux. */
export function addonMatches(fileOutput, arch, plat = "darwin") {
  if (plat === "linux") {
    return (
      fileOutput.startsWith("ELF 64-bit") &&
      fileOutput.includes(arch === "arm64" ? "ARM aarch64" : "x86-64")
    );
  }
  return fileOutput.includes(arch === "arm64" ? "arm64" : "x86_64");
}

/** Every .node file must be a Mach-O (macOS) or an ELF (Linux) for `arch` (pnpm installs host binaries). */
export function checkAddons(appDir, arch, plat = "darwin") {
  const bad = [];
  walk(appDir, (p) => {
    if (!p.endsWith(".node")) return;
    const out = execFileSync("/usr/bin/file", ["-b", p], { encoding: "utf8" });
    if (!addonMatches(out, arch, plat)) bad.push(`${p.slice(appDir.length + 1)}: ${out.trim()}`);
  });
  return bad;
}

/**
 * Linux cross build: addons that compile at install (node-pty has no Linux prebuild) were built for
 * the host. Rebuild them for `arch` with the cross toolchain (`g++-aarch64-linux-gnu` on Debian
 * and Ubuntu); the addon check afterwards still refuses anything left over for the wrong arch.
 */
export function rebuildCompiledAddons(appDir, arch) {
  const prefix = arch === "arm64" ? "aarch64-linux-gnu" : "x86_64-linux-gnu";
  const store = join(appDir, "node_modules", ".pnpm");
  const dirs = existsSync(store)
    ? readdirSync(store)
        .filter((n) => /^node-pty@/.test(n))
        .map((n) => join(store, n, "node_modules", "node-pty"))
    : [];
  if (dirs.length === 0) return 0;
  const gyp = join(
    execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(),
    "npm",
    "node_modules",
    "node-gyp",
    "bin",
    "node-gyp.js",
  );
  const env = {
    ...process.env,
    CC: `${prefix}-gcc`,
    CXX: `${prefix}-g++`,
    CC_target: `${prefix}-gcc`,
    CXX_target: `${prefix}-g++`,
    AR: `${prefix}-ar`,
    LINK: `${prefix}-g++`,
  };
  for (const dir of dirs) {
    rmSync(join(dir, "build"), { recursive: true, force: true });
    run(process.execPath, [gyp, "rebuild", `--arch=${arch}`, `--target_arch=${arch}`], {
      cwd: dir,
      env,
    });
  }
  return dirs.length;
}

/** `name` → `{ dir, deps }` for every workspace package in the exported tree. */
function workspacePackages(appDir) {
  const out = new Map();
  for (const group of ["apps", "packages"]) {
    if (!existsSync(join(appDir, group))) continue;
    for (const name of readdirSync(join(appDir, group))) {
      const file = join(appDir, group, name, "package.json");
      if (!existsSync(file)) continue;
      const pkg = JSON.parse(readFileSync(file, "utf8"));
      out.set(pkg.name, { dir: `${group}/${name}`, deps: Object.keys(pkg.dependencies ?? {}) });
    }
  }
  return out;
}

/** The workspace packages reachable from the entry points, with `SERVER_SUBSETS` applied. */
export function workspaceClosure(appDir, subsets = SERVER_SUBSETS) {
  const all = workspacePackages(appDir);
  const byDir = new Map([...all].map(([name, p]) => [p.dir, name]));
  const closure = new Map();
  const queue = ENTRY_WORKSPACES.map((d) => byDir.get(d)).filter(Boolean);
  while (queue.length) {
    const name = queue.shift();
    if (closure.has(name)) continue;
    const pkg = all.get(name);
    const subset = subsets[name];
    const deps = subset ? pkg.deps.filter((d) => subset.deps.includes(d)) : pkg.deps;
    closure.set(name, { dir: pkg.dir, deps, subset });
    for (const d of deps) if (all.has(d)) queue.push(d);
  }
  return { all, closure };
}

/**
 * Cuts the installed tree down to what psyched and the CLI can load:
 * - workspace packages outside the closure (apps/node, packages/ui, packages/testing, …) go;
 * - `SERVER_SUBSETS` keep only their listed sources and dependencies;
 * - `.pnpm` entries not reachable from the closure's dependencies (pnpm's symlink graph) go;
 * - `DROP_PACKAGES`, sourcemaps and type declarations in node_modules go.
 * pnpm installs per workspace package, so `--filter` alone keeps every dependency of a package
 * even when the Gateway imports one file of it.
 */
export function pruneToServerSubset(
  appDir,
  { subsets = SERVER_SUBSETS, drop = DROP_PACKAGES } = {},
) {
  const { all, closure } = workspaceClosure(appDir, subsets);
  const stats = { workspaces: 0, packages: 0, files: 0 };
  for (const [name, pkg] of all) {
    if (closure.has(name)) continue;
    rmSync(join(appDir, pkg.dir), { recursive: true, force: true });
    stats.workspaces++;
  }
  for (const [, pkg] of closure) {
    if (!pkg.subset) continue;
    const keep = new Set(pkg.subset.src.map((f) => join(appDir, pkg.dir, f)));
    walk(join(appDir, pkg.dir, "src"), (p) => {
      if (!keep.has(p)) rmSync(p);
    });
    const nm = join(appDir, pkg.dir, "node_modules");
    for (const dep of depNames(nm)) {
      if (!pkg.deps.includes(dep)) rmSync(join(nm, dep), { recursive: true, force: true });
    }
  }

  stats.packages = prunePnpmStore(
    appDir,
    [...closure].map(([, pkg]) => join(appDir, pkg.dir, "node_modules")),
    drop,
  );
  removeDanglingLinks(join(appDir, "node_modules"));
  for (const [, pkg] of closure) removeDanglingLinks(join(appDir, pkg.dir, "node_modules"));

  walk(join(appDir, "node_modules"), (p) => {
    if (DEAD_FILE.test(p)) {
      rmSync(p);
      stats.files++;
    }
  });
  // codesign cannot seal a link to nothing ("No such file or directory" for the whole app).
  stats.links = removeAllDanglingLinks(appDir);
  return stats;
}

const IMPORT_RE =
  /(?:^|[\s;}])(?:import|export)\s+(?!type\s)(?:[^'"`;]*?\sfrom\s*)?["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g;

/**
 * Every bare import in the shipped workspace sources must resolve: pnpm links a package's direct
 * dependencies into its own node_modules, so that is where each one has to be after pruning.
 * Lazy `import()`s count too; they are what a boot smoke would miss.
 */
export function checkImports(appDir, subsets = SERVER_SUBSETS, drop = DROP_PACKAGES) {
  const { closure } = workspaceClosure(appDir, subsets);
  const builtins = new Set(builtinModules);
  // Dropped on purpose; whoever imports one must cope with its absence (image-resize.ts falls back).
  const dropped = new Set(drop);
  const missing = [];
  for (const [name, pkg] of closure) {
    const root = join(appDir, pkg.dir);
    if (!existsSync(join(root, "src"))) continue;
    walk(
      join(root, "src"),
      (p) => {
        if (!/\.(m?ts|m?js)$/.test(p) || /\.test\.|\.spec\.|\.d\.m?ts$/.test(p)) return;
        const text = readFileSync(p, "utf8");
        for (const m of text.matchAll(IMPORT_RE)) {
          const spec = m[1] ?? m[2];
          if (/^[./#]/.test(spec) || spec.startsWith("node:") || builtins.has(spec)) continue;
          const parts = spec.split("/");
          const dep = spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
          if (dep === name || dropped.has(dep) || existsSync(join(root, "node_modules", dep)))
            continue;
          missing.push(`${relative(appDir, p).split(sep).join("/")}: ${spec}`);
        }
      },
      // Test suites other packages' tests import (`@psyche/browser/conformance` needs vitest).
      (_p, dir) => !["test", "__tests__", "conformance"].includes(dir),
    );
  }
  return missing;
}

/** Strips local symbols from the Node runtime (≈ 24 MB) and signs it ad-hoc again so it runs. */
function stripRuntime(node) {
  run("strip", ["-x", node]);
  run("codesign", ["--force", "--sign", "-", node]);
}

/**
 * Linux: strips the Node runtime when the host can (GNU strip handles only its own architecture;
 * a cross build keeps the symbols and says so). No signing step.
 */
function stripRuntimeLinux(node, arch) {
  if (arch !== (hostArch() === "arm64" ? "arm64" : "x64")) {
    process.stdout.write(
      `kept the symbols of the ${arch} Node runtime (strip is for the host's architecture)\n`,
    );
    return;
  }
  run("strip", ["--strip-unneeded", node]);
}

// Node's compile cache (V8 code and stripped TypeScript) saves ≈ 150 ms of every start. It lives
// in the per-user cache, outside the signed bundle, and only when HOME is known (launchd sets it).
const COMPILE_CACHE = `if [ -z "\${NODE_COMPILE_CACHE:-}" ] && [ -n "\${HOME:-}" ]; then
  NODE_COMPILE_CACHE="$HOME/Library/Caches/com.psyche.gateway/node-compile-cache"
  export NODE_COMPILE_CACHE
fi`;

// Linux: the same cache under $XDG_CACHE_HOME (else ~/.cache), outside the installed tree, which
// is root-owned for the server's deb and rpm.
const COMPILE_CACHE_LINUX = `if [ -z "\${NODE_COMPILE_CACHE:-}" ]; then
  if [ -n "\${XDG_CACHE_HOME:-}" ]; then
    NODE_COMPILE_CACHE="$XDG_CACHE_HOME/psyche/node-compile-cache"
  elif [ -n "\${HOME:-}" ]; then
    NODE_COMPILE_CACHE="$HOME/.cache/psyche/node-compile-cache"
  fi
  [ -z "\${NODE_COMPILE_CACHE:-}" ] || export NODE_COMPILE_CACHE
fi`;

// Both launchers find the bundle through any symlinks to them (`/usr/local/bin/psyche`).
const RESOLVE_HERE = `self=$0
case $self in */*) ;; *) self=./$self ;; esac
while [ -L "$self" ]; do
  link=$(readlink "$self")
  case $link in /*) self=$link ;; *) self=\${self%/*}/$link ;; esac
done
here=\${self%/*}`;

/**
 * The bundled skills the Gateway loads from `app/skills` (issue #506). The Gateway resolves the
 * folder four levels up from `apps/gateway/src/compose/skills.ts`; this checks that the folder is
 * there, that the path still lands on it, and that every skill folder has a `SKILL.md` naming
 * itself. Returns the skill names; throws so a bundle without skills never ships.
 */
export function checkShippedSkills(appDir) {
  const dir = join(appDir, "skills");
  const resolved = resolve(appDir, "apps/gateway/src/compose", "../../../../skills");
  if (resolved !== dir)
    throw new Error(`the Gateway would look for skills at ${resolved}, not ${dir}`);
  if (!existsSync(dir)) throw new Error(`bundled skills folder missing: ${dir}`);
  const names = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const md = join(dir, entry.name, "SKILL.md");
    if (!existsSync(md)) throw new Error(`bundled skill ${entry.name} has no SKILL.md`);
    const name = /^name:\s*(\S+)\s*$/m.exec(readFileSync(md, "utf8"))?.[1];
    if (name !== entry.name)
      throw new Error(`bundled skill ${entry.name}: SKILL.md names "${name ?? ""}"`);
    names.push(entry.name);
  }
  if (names.length === 0) throw new Error(`no bundled skills in ${dir}`);
  return names.sort();
}

/**
 * Runs `psyched --bundle-check` (apps/gateway/src/bundle-check.ts) with the bundle's own runtime and a
 * fresh home: migrations on a new database, the templates, the skills (all of those shipped must
 * load), the sandbox image context, the MCP bridge, and a PDF through the
 * extraction worker, each found through @psyche/assets from where the bundle sits.
 */
/** How to start psyched from the bundle: the sh launcher, or node.exe directly on Windows. */
function psychedCommand(bundle, args) {
  return IS_WIN
    ? { cmd: join(bundle, "runtime", "node.exe"), args: [...psychedNodeArgs(bundle), ...args] }
    : { cmd: join(bundle, "psyched"), args };
}

/** Only PSYCHE_HOME (plus what Node itself needs on Windows). */
function smokeEnv(extra) {
  return IS_WIN ? minimalWinEnv(extra) : extra;
}

function smokeBundle(bundle, home) {
  const app = join(bundle, "app");
  const ps = psychedCommand(bundle, ["--bundle-check"]);
  const out = execFileSync(ps.cmd, ps.args, {
    encoding: "utf8",
    env: smokeEnv({ PSYCHE_HOME: home }),
    stdio: ["ignore", "pipe", "inherit"],
  });
  const check = JSON.parse(out.trim().split("\n").pop());
  const shipped = checkShippedSkills(app);
  if (check.skills !== shipped.length)
    throw new Error(`the bundle loads ${check.skills} of ${shipped.length} shipped skills`);
  if (check.root !== realpathSync(app))
    throw new Error(`the bundle looks for its assets in ${check.root}, not ${app}`);
  process.stdout.write(
    `smoke: bundle check ok: ${check.migrations} migrations on a fresh database, ${check.templates} templates, ${check.skills} bundled skills, a PDF through the extraction worker\n`,
  );
}

/**
 * Loads each native addon and the libraries pruned the hardest with the bundle's own runtime, from
 * the workspace package that depends on them: a file `prune-package-waste.mjs` took that the
 * runtime needs fails here, not on the owner's Mac. The Gateway boot does not reach all of them
 * (the vault, the browser and PDF extraction are lazy).
 */
function smokeNative(bundle, home) {
  const app = join(bundle, "app");
  // macOS bundles download onnxruntime on first use; Linux and Windows bundles ship it.
  const shipsOnnx = platform() !== "darwin";
  const script = `
    import { createRequire } from "node:module";
    const need = createRequire(${JSON.stringify(join(app, "apps", "gateway", "dist", "main.mjs"))});
    const Sqlite = need("better-sqlite3");
    const db = new Sqlite(":memory:");
    need("sqlite-vec").load(db);
    const Cipher = need("better-sqlite3-multiple-ciphers");
    const vault = new Cipher(${JSON.stringify(join(home, "native-check.db"))});
    vault.pragma("cipher='sqlcipher'");
    vault.pragma("key='smoke'");
    vault.prepare("create table t (a)").run();
    if (typeof need("playwright-core").chromium.launch !== "function") throw new Error("playwright-core");
    if (${JSON.stringify(shipsOnnx)}) {
      if (typeof need("onnxruntime-node").InferenceSession !== "function") throw new Error("onnxruntime-node");
    } else {
      // Downloaded on first enable of semantic search, never part of the app: it must not be here.
      for (const name of ["onnxruntime-node", "onnxruntime-common"]) {
        let found = true;
        try { need(name); } catch (e) { found = e?.code !== "MODULE_NOT_FOUND"; if (found) throw e; }
        if (found) throw new Error(name + " is in the bundle");
      }
    }
    process.stdout.write(JSON.stringify({ sqlite: db.prepare("select sqlite_version() v").get().v, vec: db.prepare("select vec_version() v").get().v }));
  `;
  const out = execFileSync(
    join(bundle, IS_WIN ? "runtime/node.exe" : "runtime/node"),
    [
      "--disable-warning=ExperimentalWarning",
      "--disable-warning=DEP0040",
      "--input-type=module",
      "-e",
      script,
    ],
    {
      cwd: app,
      encoding: "utf8",
      env: IS_WIN ? minimalWinEnv({ USERPROFILE: home }) : { PATH: "/usr/bin:/bin", HOME: home },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const v = JSON.parse(out);
  process.stdout.write(
    `smoke: external packages load (sqlite ${v.sqlite}, sqlite-vec ${v.vec}, sqlcipher, playwright-core, ${shipsOnnx ? "onnxruntime" : "no onnxruntime (downloaded on first use)"})\n`,
  );
}

export const PSYCHED_LAUNCHER = `#!/bin/sh
# Psyche Gateway (psyched) from Psyche.app. Needs only PSYCHE_HOME; no Node, PATH or checkout.
# A 4 MB young generation keeps an idle Gateway near 200 MB instead of ≈ 330 MB.
${RESOLVE_HERE}
${COMPILE_CACHE}
# Electron's fuses (RunAsNode, NODE_OPTIONS, the inspector) cover only Electron. This Node is not an
# Electron process, so the same doors are closed by hand: the environment cannot add code to the
# Gateway, and the per-user module folders are not searched (psyched-harden.cjs,
# docs/design/updates-and-install-2026.md §2.9). This is DEFENCE IN DEPTH, not a boundary: the
# LaunchAgent plist is user-writable, and the signed runtime/node can be run directly with any
# arguments, so nothing may trust runtime/node's identity or its command line.
unset NODE_OPTIONS NODE_PATH NODE_REPL_EXTERNAL_MODULE
PSYCHE_BUILD_INFO="$here/build-info.json"
export PSYCHE_BUILD_INFO
exec "$here/runtime/node" --max-semi-space-size=4 --optimize-for-size --disable-warning=ExperimentalWarning --disable-warning=DEP0040 --require "$here/psyched-harden.cjs" "$here/app/apps/gateway/dist/main.mjs" "$@"
`;

/**
 * Preloaded with --require. CommonJS resolution falls back to ~/.node_modules and ~/.node_libraries
 * (and $PREFIX/lib/node) when a package is not found beside the code; ESM imports never do. Node has
 * no flag to turn that off, so: compute the global lookup paths again as if HOME were nowhere, then
 * put HOME back. Anything the bundle ships resolves from the bundle as before; nothing is picked up
 * from a folder a same-user process could write to.
 */
export const PSYCHED_HARDEN = `"use strict";
const Module = require("node:module");
const home = process.env.HOME;
const nodePath = process.env.NODE_PATH;
try {
  process.env.HOME = "/var/empty";
  delete process.env.NODE_PATH;
  Module._initPaths();
} finally {
  if (home === undefined) delete process.env.HOME;
  else process.env.HOME = home;
  if (nodePath !== undefined) process.env.NODE_PATH = nodePath;
}
`;

export const PSYCHE_LAUNCHER = `#!/bin/sh
# The psyche CLI from Psyche.app, on the same runtime as psyched, closed the same way (defence in
# depth, not a boundary: see PSYCHED_LAUNCHER).
${RESOLVE_HERE}
${COMPILE_CACHE}
unset NODE_OPTIONS NODE_PATH NODE_REPL_EXTERNAL_MODULE
exec "$here/runtime/node" --disable-warning=ExperimentalWarning --disable-warning=DEP0040 --require "$here/psyched-harden.cjs" "$here/app/apps/cli/dist/main.mjs" "$@"
`;

// The Linux launchers differ only in where the compile cache goes.
export const PSYCHED_LAUNCHER_LINUX = PSYCHED_LAUNCHER.replace(
  COMPILE_CACHE,
  () => COMPILE_CACHE_LINUX,
);
export const PSYCHE_LAUNCHER_LINUX = PSYCHE_LAUNCHER.replace(
  COMPILE_CACHE,
  () => COMPILE_CACHE_LINUX,
);

async function smoke(bundle) {
  const home = mkdtempSync(join(IS_WIN ? tmpdir() : "/tmp", "psy-smoke-"));
  try {
    const ps = psychedCommand(bundle, []);
    const child = spawn(ps.cmd, ps.args, {
      // Only what launchd gives it plus PSYCHE_HOME; PSYCHE_PORT=0 avoids a clash with a running Gateway.
      env: smokeEnv({ PSYCHE_HOME: home, PSYCHE_PORT: "0", PSYCHE_BROWSER: "off" }),
      stdio: ["ignore", "ignore", "pipe"],
    });
    const LISTENING = /"msg":"gateway listening","origin":"(http:\/\/127\.0\.0\.1:\d+)"/;
    // The Gateway logs to $PSYCHE_HOME/logs/gateway.log (it rotates its own file); stderr only
    // carries what could not reach the file, or a crash. Read both.
    const origin = await new Promise((ok, fail) => {
      let buf = "";
      const logFile = join(home, "logs", "gateway.log");
      const done = (fn, v) => {
        clearTimeout(t);
        clearInterval(poll);
        fn(v);
      };
      const look = () => {
        let text = buf;
        try {
          text += readFileSync(logFile, "utf8");
        } catch {}
        const m = LISTENING.exec(text);
        if (m) done(ok, m[1]);
      };
      const t = setTimeout(() => done(fail, new Error(`psyched did not start:\n${buf}`)), 30_000);
      const poll = setInterval(look, 100);
      child.stderr.on("data", (d) => {
        buf += String(d);
        look();
      });
      child.on("exit", (code) => {
        look();
        done(fail, new Error(`psyched exited ${code}:\n${buf}`));
      });
    });
    const health = await (await fetch(`${origin}/healthz`)).json();
    child.kill("SIGTERM");
    // Windows keeps the files of a running process open: the home cannot go before it exits.
    if (IS_WIN) await new Promise((r) => child.once("exit", r));
    if (health?.ok !== true) throw new Error(`/healthz answered ${JSON.stringify(health)}`);
    process.stdout.write(`smoke: psyched healthy at ${origin}/healthz with only PSYCHE_HOME set\n`);
    smokeBundle(bundle, home);
    smokeNative(bundle, home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

async function main(argv) {
  const opt = (n) => {
    const i = argv.indexOf(n);
    return i === -1 ? undefined : argv[i + 1];
  };
  const arch = opt("--arch") ?? (hostArch() === "arm64" ? "arm64" : "x64");
  const plat = opt("--platform") ?? platform();
  if (plat !== "darwin" && plat !== "win32" && plat !== "linux")
    throw new Error("--platform must be darwin, linux or win32");
  if (plat !== platform())
    throw new Error(
      `--platform ${plat} needs a ${plat} host: native addons are installed for the host`,
    );
  if (arch !== "arm64" && arch !== "x64") throw new Error("--arch must be arm64 or x64");
  if (arch !== (hostArch() === "arm64" ? "arm64" : "x64") && !(plat === "linux" && CROSS)) {
    throw new Error(
      `--arch ${arch} needs a ${arch} host: native addons are installed for the host (Linux: PSYCHE_CROSS_ARCH=1 installs the other architecture's prebuilt addons)`,
    );
  }
  const out = resolve(opt("--out") ?? join(ROOT, "apps/gateway/dist-bin", `${plat}-${arch}`));
  const bundle = join(out, "psyched");
  const app = join(bundle, "app");
  if (argv.includes("--smoke-only")) return smoke(bundle);
  const version = pinnedNodeVersion();
  rmSync(bundle, { recursive: true, force: true });
  mkdirSync(join(bundle, "runtime"), { recursive: true });

  // 1. The tracked tree (committed state of this checkout, like `git archive`).
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT })
    .toString("utf8")
    .split("\0")
    .filter(Boolean);
  mkdirSync(app, { recursive: true });
  for (const f of files) {
    const src = join(ROOT, f);
    if (!existsSync(src)) continue;
    mkdirSync(join(app, f, ".."), { recursive: true });
    cpSync(src, join(app, f));
  }

  // 2. Production dependencies of the Gateway and the CLI, for this host.
  pnpm(
    [
      "install",
      "--frozen-lockfile",
      "--prod",
      "--prefer-offline",
      "--filter",
      "@psyche/gateway...",
      "--filter",
      "@psyche/cli...",
      // Linux cross build (PSYCHE_CROSS_ARCH=1): the other architecture's optional packages, and
      // prebuild-install (better-sqlite3 and friends) fetches that architecture's binaries.
      ...(CROSS && arch !== (hostArch() === "arm64" ? "arm64" : "x64")
        ? ["--cpu", arch, "--os", "linux", "--libc", "glibc", "--config.sideEffectsCache=false"]
        : []),
    ],
    {
      cwd: app,
      env: {
        ...process.env,
        CI: "1",
        ELECTRON_SKIP_BINARY_DOWNLOAD: "1",
        PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
        ...(CROSS
          ? { npm_config_arch: arch, npm_config_target_arch: arch, npm_config_platform: plat }
          : {}),
      },
    },
  );

  if (CROSS && arch !== (hostArch() === "arm64" ? "arm64" : "x64")) {
    const n = rebuildCompiledAddons(app, arch);
    process.stdout.write(`rebuilt ${n} compiled addon(s) for ${arch}
`);
  }

  // 4. Drop what the runtime never reads.
  for (const p of PRUNE) rmSync(join(app, p), { recursive: true, force: true });
  rmSync(join(app, "node_modules/.cache"), { recursive: true, force: true });
  const notShipped = plat === "darwin" ? RUNTIME_DOWNLOADS : [];
  const cut = pruneToServerSubset(app, { drop: [...DROP_PACKAGES, ...notShipped] });
  process.stdout.write(
    `pruned ${cut.workspaces} workspace package(s), ${cut.packages} unreachable package(s), ${cut.files} map/declaration file(s), ${cut.links} dangling link(s)\n`,
  );
  const shippedSkills = checkShippedSkills(app);
  process.stdout.write(`bundled skills: ${shippedSkills.join(", ")}\n`);
  const missing = checkImports(app, SERVER_SUBSETS, [...DROP_PACKAGES, ...notShipped]);
  if (missing.length) throw new Error(`imports that no longer resolve:\n${missing.join("\n")}`);

  const bundles = await bundleGateway(app, { root: ROOT });
  const dropped = discardSources(app, {
    external: EXTERNAL.filter((name) => !notShipped.includes(name)),
  });
  const sizes = Object.entries(bundles)
    .map(([f, n]) => `${f} ${(n / 1e6).toFixed(1)} MB`)
    .join(", ");
  process.stdout.write(
    `bundled with esbuild: ${sizes}; sources dropped, ${dropped.external.length} external package(s) kept (${dropped.external.join(", ")}), ${dropped.packages} more pnpm entries removed\n`,
  );

  const pruned = pruneForeignPrebuilds(app, arch, plat);
  process.stdout.write(`pruned ${pruned} prebuilt addon(s) for other platforms\n`);
  const waste = prunePackageWaste(app);
  process.stdout.write(
    `pruned ${(waste.installed / 1e6).toFixed(0)} MB of docs/tests/sources from ${waste.packages} package(s), ${(waste.workspaces / 1e6).toFixed(1)} MB of workspace tests, ${(waste.dupes / 1e6).toFixed(0)} MB of duplicate libraries\n`,
  );
  // After the waste pass, which finds packages through the pnpm store layout.
  if (IS_WIN) {
    const hoisted = hoistPnpmLayout(app);
    const links = findLinks(app);
    if (links.length) throw new Error(`links left in the Windows bundle:\n${links.join("\n")}`);
    process.stdout.write(`hoisted ${hoisted} package(s) into a flat node_modules without links\n`);
  }
  const bad = IS_WIN ? checkAddonsWin32(app, arch) : checkAddons(app, arch, plat);
  if (bad.length) throw new Error(`native addons for the wrong architecture:\n${bad.join("\n")}`);

  // 5. Runtime, launchers, service template (LaunchAgent plist / scheduled task), build info.
  const supervisor = await import(pathToFileURL(join(ROOT, "apps/cli/src/supervisor.ts")).href);
  if (IS_WIN) {
    const rt = await nodeRuntimeWin32(version, arch);
    try {
      cpSync(rt.node, join(bundle, "runtime", "node.exe"));
    } finally {
      rt.cleanup();
    }
    writeFileSync(join(bundle, "psyched.cmd"), PSYCHED_CMD);
    writeFileSync(join(bundle, "psyche.cmd"), PSYCHE_CMD);
    // The service host and the scheduled task the desktop (and `psyche start`) register; the
    // template's {{PSYCHED_DIR}} is this folder once installed (apps/cli/src/supervisor.ts).
    writeFileSync(join(bundle, supervisor.SERVICE_HOST_FILE), supervisor.SERVICE_HOST_SCRIPT);
    const dir = "{{PSYCHED_DIR}}";
    const node = `${dir}\\runtime\\node.exe`;
    supervisor.writeTaskXml(
      join(bundle, supervisor.TASK_TEMPLATE_FILE),
      supervisor.renderScheduledTaskXml({
        node,
        serviceHost: `${dir}\\${supervisor.SERVICE_HOST_FILE}`,
        program: node,
        args: [
          "--max-semi-space-size=4",
          "--optimize-for-size",
          "--disable-warning=ExperimentalWarning",
          "--disable-warning=DEP0040",
          `${dir}\\app\\apps\\gateway\\dist\\main.mjs`,
        ],
        psycheHome: "{{PSYCHE_HOME}}",
        userId: "{{USER_ID}}",
        taskName: "{{TASK_NAME}}",
      }),
    );
    const longest = longestPath(bundle);
    process.stdout.write(`longest path in the bundle: ${longest.length} chars (${longest})\n`);
  } else if (plat === "linux") {
    // No service template: the psyche-server package renders its systemd units
    // (deploy/linux-server/build.mjs). GNU strip, and no signing step.
    const rt = await nodeRuntime(version, arch, "linux");
    try {
      cpSync(rt.node, join(bundle, "runtime/node"));
    } finally {
      rt.cleanup();
    }
    chmodSync(join(bundle, "runtime/node"), 0o755);
    stripRuntimeLinux(join(bundle, "runtime/node"), arch);
    writeFileSync(join(bundle, "psyched"), PSYCHED_LAUNCHER_LINUX, { mode: 0o755 });
    writeFileSync(join(bundle, "psyched-harden.cjs"), PSYCHED_HARDEN, { mode: 0o644 });
    writeFileSync(join(bundle, "psyche"), PSYCHE_LAUNCHER_LINUX, { mode: 0o755 });
  } else {
    const rt = await nodeRuntime(version, arch);
    try {
      cpSync(rt.node, join(bundle, "runtime/node"));
    } finally {
      rt.cleanup();
    }
    chmodSync(join(bundle, "runtime/node"), 0o755);
    stripRuntime(join(bundle, "runtime/node"));
    writeFileSync(join(bundle, "psyched"), PSYCHED_LAUNCHER, { mode: 0o755 });
    writeFileSync(join(bundle, "psyched-harden.cjs"), PSYCHED_HARDEN, { mode: 0o644 });
    writeFileSync(join(bundle, "psyche"), PSYCHE_LAUNCHER, { mode: 0o755 });
    writeFileSync(
      join(bundle, "com.psyche.gateway.plist.template"),
      supervisor.renderLaunchAgentPlist({ program: "{{PSYCHED}}", psycheHome: "{{PSYCHE_HOME}}" }),
    );
  }
  let bytes = 0;
  walk(bundle, (_p, st) => {
    bytes += st.size;
  });
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
  const pkg = JSON.parse(readFileSync(join(ROOT, "apps/gateway/package.json"), "utf8"));
  const builtAt = new Date().toISOString();
  const appVersion = process.env.PSYCHE_VERSION ?? pkg.version;
  // Opaque and unique per built bundle (even two builds of one commit): the handshake carries it
  // and the desktop restarts a Gateway whose build is not its own (updates design §2.10).
  const build = createHash("sha256")
    .update(`${appVersion}\0${commit}\0${builtAt}`)
    .digest("hex")
    .slice(0, 16);
  writeFileSync(
    join(bundle, "build-info.json"),
    `${JSON.stringify({ version: appVersion, build, commit, node: version, arch, ...(plat === "linux" ? { platform: "linux" } : {}), builtAt, bytes }, null, 2)}\n`,
  );
  process.stdout.write(
    `built ${bundle} (${(bytes / 1e6).toFixed(0)} MB, Node ${version}, ${plat}-${arch})\n`,
  );
  process.stdout.write(
    `${checkBudget(IS_WIN ? "psychedWin32MB" : plat === "linux" ? "psychedLinuxMB" : "psychedMB", treeSize(bundle))}\n`,
  );

  // A cross build cannot run its own Node here.
  if (argv.includes("--smoke")) await smoke(bundle);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`build-psyched: ${err.message}\n`);
    process.exit(1);
  });
}
