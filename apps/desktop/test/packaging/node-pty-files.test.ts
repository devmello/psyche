import { describe, expect, it } from "vitest";
import { keepNodePtyLibFile } from "../../src/packaging/node-pty.ts";

describe("node-pty lib/ files in the packaged app", () => {
  it("keeps what the macOS and Linux terminals load", () => {
    for (const f of [
      "",
      "index.js",
      "utils.js",
      "unixTerminal.js",
      "terminal.js",
      "eventEmitter2.js",
      "interfaces.js",
      "types.js",
    ]) {
      expect(keepNodePtyLibFile(f, "darwin"), f).toBe(true);
      expect(keepNodePtyLibFile(f, "linux"), f).toBe(true);
    }
  });

  it("drops source maps and the package's own tests on every platform", () => {
    for (const f of ["index.js.map", "unixTerminal.test.js", "testUtils.test.js.map"]) {
      expect(keepNodePtyLibFile(f, "darwin"), f).toBe(false);
      expect(keepNodePtyLibFile(f, "win32"), f).toBe(false);
    }
  });

  it("drops the Windows-only modules and the conout worker off Windows", () => {
    for (const f of [
      "windowsPtyAgent.js",
      "windowsTerminal.js",
      "windowsConoutConnection.js",
      "conpty_console_list_agent.js",
      "shared",
      "shared/conout.js",
      "worker",
      "worker/conoutSocketWorker.js",
    ]) {
      expect(keepNodePtyLibFile(f, "darwin"), f).toBe(false);
      expect(keepNodePtyLibFile(f, "linux"), f).toBe(false);
    }
  });

  it("keeps the Windows modules for the win32 target", () => {
    expect(keepNodePtyLibFile("windowsTerminal.js", "win32")).toBe(true);
    expect(keepNodePtyLibFile("worker/conoutSocketWorker.js", "win32")).toBe(true);
  });
});
