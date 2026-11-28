#!/usr/bin/env node
// Diffs two V8 heap snapshots by constructor: count and self (shallow) size of each (type, name).
// Usage: node snapshot-diff.mjs start.heapsnapshot end.heapsnapshot [top=30]
import { readFileSync } from "node:fs";

function summarize(path) {
  const snap = JSON.parse(readFileSync(path, "utf8"));
  const f = snap.snapshot.meta.node_fields;
  const stride = f.length;
  const iType = f.indexOf("type");
  const iName = f.indexOf("name");
  const iSize = f.indexOf("self_size");
  const types = snap.snapshot.meta.node_types[0];
  const out = new Map();
  const n = snap.nodes;
  for (let i = 0; i < n.length; i += stride) {
    const type = types[n[i + iType]];
    if (type === "hidden" || type === "synthetic") continue;
    let name = snap.strings[n[i + iName]];
    if (type === "string" || type === "concatenated string" || type === "sliced string") {
      name = "(string)";
    } else if (type === "code") name = "(code)";
    else if (name.length > 60) name = `${name.slice(0, 60)}...`;
    const key = `${type}:${name}`;
    const e = out.get(key) ?? { count: 0, size: 0 };
    e.count += 1;
    e.size += n[i + iSize];
    out.set(key, e);
  }
  return out;
}

const [a, b, top = "30"] = process.argv.slice(2);
if (!a || !b) {
  console.error("usage: snapshot-diff.mjs start.heapsnapshot end.heapsnapshot [top]");
  process.exit(2);
}
const s = summarize(a);
const e = summarize(b);
const rows = [];
for (const key of new Set([...s.keys(), ...e.keys()])) {
  const x = s.get(key) ?? { count: 0, size: 0 };
  const y = e.get(key) ?? { count: 0, size: 0 };
  rows.push({ key, dCount: y.count - x.count, dSize: y.size - x.size, count: y.count });
}
rows.sort((p, q) => q.dSize - p.dSize);
const total = rows.reduce((t, r) => t + r.dSize, 0);
console.log(`total self-size delta: ${(total / 1024 / 1024).toFixed(2)} MB`);
console.log("dSize(KB)\tdCount\tcount\tconstructor");
for (const r of rows.slice(0, Number(top))) {
  console.log(`${(r.dSize / 1024).toFixed(1)}\t${r.dCount}\t${r.count}\t${r.key}`);
}
