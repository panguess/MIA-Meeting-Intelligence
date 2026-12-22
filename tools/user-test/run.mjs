#!/usr/bin/env node
// Tests MIA like a real user. Nothing is sent to OpenAI or Groq.
//   node run.mjs                 all everyday scenarios on this repo's web/ (about 5 min)
//   node run.mjs --live          the same on the published site
//   node run.mjs call offline    only these scenarios
//   node run.mjs hour            a real 60-minute recording (takes over an hour)
//   node run.mjs --list
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { Person } from "./user.mjs";
import { toneWav } from "./sim.mjs";
import { SCENARIOS } from "./scenarios.mjs";

const here = path.dirname(fileURLToPath(import.meta.url)), args = process.argv.slice(2);
const live = args.includes("--live"), names = args.filter(a => !a.startsWith("--"));
const web = (args.find(a => a.startsWith("--web=")) || "").slice(6) || path.join(here, "../../web");
const tmp = (args.find(a => a.startsWith("--out=")) || "").slice(6) || path.join(os.tmpdir(), "mia-user-test");
if (args.includes("--list")) { for (const [k, s] of Object.entries(SCENARIOS)) console.log(k.padEnd(16) + s.story); process.exit(); }
for (const n of names) if (!SCENARIOS[n]) { console.error("Unknown scenario: " + n); process.exit(2); }
fs.mkdirSync(tmp, { recursive: true });

const todo = names.length ? names : Object.keys(SCENARIOS).filter(k => !SCENARIOS[k].long);
const results = [];
async function one(name) {
  const s = SCENARIOS[name], t0 = Date.now(), o = s.opts || {};
  const wav = o.silent ? toneWav(path.join(tmp, "silence.wav"), 60, { silent: true }) : toneWav(path.join(tmp, o.long ? "hour.wav" : "talk.wav"), o.long ? 3700 : 400);
  let p, error = "";
  try {
    p = await Person.open(name, { keys: "both", piece: 8, live, web, tmp, wav, ...o });
    await s.play(p, { tmp, web, here });
    await p.close();
  } catch (e) {
    error = String(e.message || e).split("\n")[0];
    if (p) { await p.shot("failed").catch(() => {}); p.found.push("Got stuck: " + error); p.notes.push("STUCK " + error + "\n      log: " + (await p.diag().catch(() => [])).slice(-5).join("\n           ")); await p.close(); }
  }
  const r = { name, story: s.story, ok: !error && !p.found.length, sec: Math.round((Date.now() - t0) / 1000), found: p ? p.found : [error], notes: p ? p.notes : [] };
  results.push(r);
  console.log((r.ok ? "PASS  " : "FAIL  ") + name + " (" + r.sec + " s)  " + s.story + "\n" + r.notes.map(n => "      " + n).join("\n"));
}
const queue = [...todo];
await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => { while (queue.length) await one(queue.shift()); }));
fs.writeFileSync(path.join(tmp, "result.json"), JSON.stringify({ at: new Date().toISOString(), target: live ? "published site" : web, results }, null, 1));
const bad = results.filter(r => !r.ok);
console.log("\n" + (results.length - bad.length) + " of " + results.length + " scenarios passed. Screenshots: " + tmp);
for (const r of bad) console.log("- " + r.name + ": " + r.found.join("; "));
process.exit(bad.length ? 1 : 0);
