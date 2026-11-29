import { createReadStream } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { createGunzip } from "node:zlib";
import { PsycheError } from "@psyche/protocol";

/**
 * A small allow-listing extractor for npm `.tgz` files (ustar, with pax and GNU long names).
 * Written for one job: unpack a few pinned files from a tarball that has already passed its
 * SHA-256, into a directory the caller then verifies again. The rules are strict on purpose:
 *
 * - every entry's path is checked, wanted or not: absolute paths, `..`, backslashes, NUL, empty or
 *   `.` segments, and a first component other than `package` reject the whole archive;
 * - anything but a regular file or a directory (symlink, hard link, device, FIFO) rejects it;
 * - only paths for which `pick(rel)` returns true are written, each once, at `<dest>/<rel>` with
 *   mode 0600 and never over an existing file; everything else is skipped without being read;
 * - size limits cap one file and the whole extraction (a tar bomb stops early).
 */
export interface SafeTarOptions {
  /** Path inside `package/` (forward slashes). Returns true to extract that file. */
  pick: (rel: string) => boolean;
  maxFileBytes: number;
  maxTotalBytes: number;
}

const BLOCK = 512;
const MAX_META = 64 * 1024;

function bad(message: string): PsycheError {
  return new PsycheError("invalid_params", `unsafe archive: ${message}`);
}

function cstr(b: Buffer, from: number, len: number): string {
  const end = b.indexOf(0, from);
  return b.toString("utf8", from, end === -1 || end > from + len ? from + len : end);
}

function octal(b: Buffer, from: number, len: number): number {
  if (((b[from] as number) & 0x80) !== 0) throw bad("base-256 sizes are not accepted");
  const s = cstr(b, from, len).trim();
  if (s === "") return 0;
  if (!/^[0-7]+$/.test(s)) throw bad("bad number in a header");
  return Number.parseInt(s, 8);
}

/** The path of an entry below `package/`, or throws. */
function relPath(name: string): string {
  if (name.includes("\0") || name.includes("\\") || name.startsWith("/")) {
    throw bad(`path ${JSON.stringify(name)}`);
  }
  const parts = name.replace(/\/+$/, "").split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) {
    throw bad(`path ${JSON.stringify(name)}`);
  }
  if (parts[0] !== "package") throw bad(`entry outside package/: ${JSON.stringify(name)}`);
  return parts.slice(1).join("/");
}

function paxPath(body: Buffer): string | undefined {
  let at = 0;
  let found: string | undefined;
  while (at < body.length) {
    const sp = body.indexOf(0x20, at);
    if (sp === -1) throw bad("bad pax record");
    const len = Number.parseInt(body.toString("ascii", at, sp), 10);
    if (!Number.isInteger(len) || len <= sp - at + 1 || at + len > body.length) {
      throw bad("bad pax record");
    }
    const record = body.toString("utf8", sp + 1, at + len - 1);
    const eq = record.indexOf("=");
    if (eq !== -1) {
      const key = record.slice(0, eq);
      if (key === "path") found = record.slice(eq + 1);
      else if (key === "linkpath") throw bad("link entry");
    }
    at += len;
  }
  return found;
}

/**
 * Extracts the picked files of `tgz` into `dest` (created, mode 0700, if missing); returns the
 * relative paths written, in archive order.
 */
export async function extractTgz(
  tgz: string,
  dest: string,
  options: SafeTarOptions,
  signal?: AbortSignal,
): Promise<string[]> {
  const written: string[] = [];
  const seen = new Set<string>();
  const root = join(dest, sep);
  const header = Buffer.alloc(BLOCK);
  let filled = 0;
  let remaining = 0; // data bytes still to read for the current entry
  let skip = 0; // padding bytes after the data
  let total = 0;
  let sink: ((chunk: Buffer) => Promise<void>) | undefined;
  let done: (() => Promise<void>) | undefined;
  let meta: Buffer[] | undefined; // pax / GNU long-name body being collected
  let metaKind: "x" | "L" | "g" | undefined;
  let nextName: string | undefined;
  let ended = false;
  let openFh: Awaited<ReturnType<typeof open>> | undefined;
  const stream = createReadStream(tgz).pipe(createGunzip());
  const fail = (err: unknown) =>
    stream.destroy(err instanceof Error ? err : new Error(String(err)));
  signal?.addEventListener(
    "abort",
    () => fail(new PsycheError("cancelled", "extraction cancelled")),
    {
      once: true,
    },
  );

  const startEntry = async (): Promise<void> => {
    if (header.every((b) => b === 0)) {
      ended = true;
      return;
    }
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : (header[i] as number);
    if (sum !== octal(header, 148, 8)) throw bad("bad header checksum");
    const type = String.fromCharCode(header[156] as number);
    const size = octal(header, 124, 12);
    let name = cstr(header, 0, 100);
    if (cstr(header, 257, 6) === "ustar") {
      const prefix = cstr(header, 345, 155);
      if (prefix !== "") name = `${prefix}/${name}`;
    }
    remaining = size;
    skip = (BLOCK - (size % BLOCK)) % BLOCK;
    sink = undefined;
    done = undefined;
    if (type === "x" || type === "L" || type === "g") {
      if (size > MAX_META) throw bad("oversized metadata");
      metaKind = type;
      meta = [];
      sink = async (c) => void meta?.push(c);
      done = async () => {
        const body = Buffer.concat(meta ?? []);
        meta = undefined;
        if (metaKind === "x") nextName = paxPath(body);
        else if (metaKind === "L") nextName = cstr(body, 0, body.length);
        else paxPath(body); // a global header: only checked for link records
        metaKind = undefined;
      };
      return;
    }
    if (type === "5") {
      relPath(nextName ?? name);
      nextName = undefined;
      return;
    }
    if (type !== "0" && type !== "\0") throw bad(`entry type ${JSON.stringify(type)} (${name})`);
    const rel = relPath(nextName ?? name);
    nextName = undefined;
    if (rel === "") throw bad("entry names the package folder itself");
    if (size > options.maxFileBytes) throw bad(`${rel} is too large`);
    if (!options.pick(rel)) return; // skipped: its data is read past, never written
    if (seen.has(rel)) throw bad(`${rel} appears twice`);
    seen.add(rel);
    total += size;
    if (total > options.maxTotalBytes) throw bad("the archive unpacks to more than the limit");
    const target = join(dest, ...rel.split("/"));
    if (!target.startsWith(root)) throw bad(`path ${rel}`);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const fh = await open(target, "wx", 0o600);
    openFh = fh;
    sink = (c) => fh.write(c).then(() => undefined);
    done = async () => {
      openFh = undefined;
      await fh.close();
      written.push(rel);
    };
  };

  await mkdir(dest, { recursive: true, mode: 0o700 });
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      let off = 0;
      while (off < chunk.length && !ended) {
        if (remaining > 0) {
          const n = Math.min(remaining, chunk.length - off);
          if (sink !== undefined) await sink(chunk.subarray(off, off + n));
          remaining -= n;
          off += n;
          if (remaining === 0 && done !== undefined) {
            const d = done;
            done = undefined;
            sink = undefined;
            await d();
          }
        } else if (skip > 0) {
          const n = Math.min(skip, chunk.length - off);
          skip -= n;
          off += n;
        } else {
          const n = Math.min(BLOCK - filled, chunk.length - off);
          chunk.copy(header, filled, off, off + n);
          filled += n;
          off += n;
          if (filled === BLOCK) {
            filled = 0;
            await startEntry();
            if (remaining === 0 && done !== undefined) {
              const d = done;
              done = undefined;
              sink = undefined;
              await d();
            }
          }
        }
      }
    }
    // Only the end-of-archive zero block proves nothing was cut off, at a block boundary or not.
    if (!ended) throw bad("the archive is truncated");
  } catch (err) {
    await openFh?.close().catch(() => {});
    if (signal?.aborted === true) throw new PsycheError("cancelled", "extraction cancelled");
    throw err;
  }
  return written;
}
