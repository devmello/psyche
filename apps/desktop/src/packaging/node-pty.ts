/**
 * Which files of node-pty's `lib/` the packaged app loads. Source maps and the package's own tests
 * never load. The Windows modules (conpty, winpty, the conout worker) load only from `lib/index.js`
 * on win32, so they ship only for the win32 target; on macOS and Linux they are dead weight.
 */
const MAP_OR_TEST = /(\.map|\.test\.js)$/;
const WINDOWS_FILES = new Set([
  "windowsPtyAgent.js",
  "windowsTerminal.js",
  "windowsConoutConnection.js",
  "conpty_console_list_agent.js",
]);
const WINDOWS_DIRS = new Set(["shared", "worker"]);

/** `relPath` is relative to node-pty's `lib/` folder ("" is the folder itself). */
export function keepNodePtyLibFile(relPath: string, platform: string): boolean {
  const parts = relPath.split(/[\\/]/).filter(Boolean);
  if (parts.length === 0) return true;
  const name = parts[parts.length - 1] ?? "";
  if (MAP_OR_TEST.test(name)) return false;
  if (platform !== "win32" && (WINDOWS_FILES.has(name) || WINDOWS_DIRS.has(parts[0] ?? ""))) {
    return false;
  }
  return true;
}
