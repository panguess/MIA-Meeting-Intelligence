// Scores one real test: the user reads script-th.txt aloud into MIA, then gives
// back MIA's transcript and report.
//   node tools/accuracy/score.mjs transcript.txt report.txt
// Pass marks are our own (see README.md), not a certification.
import fs from "node:fs";
await import("../../web/accuracy.js");
const [heardFile, reportFile] = process.argv.slice(2);
if (!heardFile) { console.log("Usage: node tools/accuracy/score.mjs transcript.txt [report.txt]"); process.exit(2); }
const script = fs.readFileSync(new URL("script-th.txt", import.meta.url), "utf8");
const heard = fs.readFileSync(heardFile, "utf8"), report = reportFile ? fs.readFileSync(reportFile, "utf8") : "";

// The same number written in digits or in words is not an error.
const same = [["ไตรมาสสี่", "ไตรมาส 4"], ["สามเรื่องหลัก", "3 เรื่องหลัก"], ["เรื่องที่สอง", "เรื่องที่ 2"], ["เรื่องที่สาม", "เรื่องที่ 3"], ["สองเจ้า", "2 เจ้า"], ["เจ้าที่สอง", "เจ้าที่ 2"]];
const norm = t => {
  t = t.normalize("NFKC").replace(/ํา/g, "ำ").replace(/^\s*\[\d[\d:]*\]/gm, "").toLowerCase();
  for (const [a, b] of same) t = t.replaceAll(a, b).replaceAll(a.replace(/\s/g, ""), b);
  return t.replace(/[^\u0e00-\u0e7fa-z0-9.]/g, "").replace(/\.(?!\d)/g, "");
};
function distance(a, b) {
  let p = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) { const q = [i]; for (let j = 1; j <= b.length; j++) q[j] = Math.min(p[j] + 1, q[j - 1] + 1, p[j - 1] + (a[i - 1] !== b[j - 1])); p = q; }
  return p[b.length];
}
const pct = v => (v * 100).toFixed(1) + "%";
const rows = [], row = (name, value, pass, note = "") => rows.push({ Check: name, Result: value, Pass: pass ? "yes" : "NO", Note: note });

const a = norm(script), b = norm(heard), cer = distance(a, b) / a.length;
row("Wrong characters in the transcript", pct(cer), cer <= 0.08, "8% or less");
const terms = [...new Set(script.match(/[A-Za-z]+(?: [A-Za-z]+)*/g))], missed = terms.filter(t => !b.includes(norm(t)));
row("English terms spelled in English", terms.length - missed.length + "/" + terms.length, missed.length <= terms.length * 0.1, missed.join(", "));
// [what, how it may be written]
const M = "\\s*(?:ล้าน|million)", facts = [["27", /27/], ["6 high risk", /\b6\b/], ["14 people", /14/], ["15 January", /15\s*(?:มกราคม|ม\.ค\.|january|jan)/i], ["3.5 million", new RegExp("3\\.5|3,500,000|สามล้านห้า|สามจุดห้า")], ["4.2 million", new RegExp("4\\.2" + M + "|4,200,000|สี่ล้านสอง|สี่จุดสอง")], ["850,000", /850,?000|แปดแสนห้า/], ["1.2 million", new RegExp("1\\.2" + M + "|1,200,000|หนึ่งล้านสอง|ล้านสอง|หนึ่งจุดสอง")]];
const lost = facts.filter(([, re]) => !re.test(heard)).map(f => f[0]);
row("Numbers and dates heard correctly", facts.length - lost.length + "/" + facts.length, !lost.length, lost.join(", "));

if (report) {
  const must = [["Somchai closes SAP accounts by 15 January", /สมชาย[^\n]*15\s*(?:มกราคม|ม\.ค\.)/], ["Wipha adds the KPI, no date", /วิภา[^\n]*KPI|KPI[^\n]*วิภา/], ["budget 4.2 million approved", /4\.2|4,200,000/], ["vendor not decided yet", /(?:ยังไม่|ไม่ได้|รอ)[^\n]*(?:Due Diligence|ตัดสินใจ|เลือก|สรุป)|Due Diligence[^\n]*(?:ก่อน|รอ)/i], ["Risk Appetite to the Audit Committee in February", /Risk Appetite[^\n]*(?:กุมภาพันธ์|ก\.พ\.)|(?:กุมภาพันธ์|ก\.พ\.)[^\n]*Risk Appetite/i], ["14 open accounts of people who left", /14/]];
  const absent = must.filter(([, re]) => !re.test(report)).map(m => m[0]);
  row("Key points in the report", must.length - absent.length + "/" + must.length, !absent.length, absent.join("; "));
  const made = globalThis.MIAAccuracy.checkReport(report, "[00:00] " + script + "\n" + (heard.match(/^\[[\d:]+\]/gm) || []).join("\n"));
  row("Details nobody said", String(made.length), !made.length, made.map(m => m.text).join(", "));
  const decided = (report.split(/\n(?=#)/).find(x => /^#+\s*(?:Decisions|มติ|การตัดสินใจ)/i.test(x)) || "").split("\n").slice(1).join("\n");
  const wrong = /850,?000|1\.2/.test(decided) && !/ยังไม่|รอ/.test(decided);
  row("No invented decision about the vendor", wrong ? "invented" : "ok", !wrong);
}
console.table(rows);
console.log("A person still has to read the report once: this compares words, not meaning.");
process.exitCode = rows.every(r => r.Pass === "yes") ? 0 : 1;
