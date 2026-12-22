// node tools/accuracy/test.mjs  — checks web/accuracy.js. No AI, no network.
import assert from "node:assert/strict";
await import("../../web/accuracy.js");
const { quietCuts, isSilent, checkReport } = globalThis.MIAAccuracy;
let n = 0;
const test = (name, fn) => { try { fn(); n++; } catch (e) { console.log("FAILED: " + name + "\n" + e.message); process.exitCode = 1; } };
const flagged = (report, transcript) => checkReport(report, "[00:00] " + transcript).map(x => x.text);

// ---- cutting ----
const rate = 16000, talk = sec => Float32Array.from({ length: sec * rate }, (_, i) => 0.3 * Math.sin(i / 8));
test("cuts fall in the pause", () => {
  const x = talk(70); x.fill(0, 26 * rate, 26.5 * rate); x.fill(0, 53 * rate, 53.5 * rate);
  const c = quietCuts(x, rate, 30);
  assert.equal(c.length, 4);
  assert.ok(c[1] > 26 * rate && c[1] < 26.5 * rate && c[2] > 53 * rate && c[2] < 53.5 * rate, String(c));
});
test("no pause at all: every second kept once, no piece too long", () => {
  const x = talk(100), c = quietCuts(x, rate, 30);
  assert.equal(c[0], 0); assert.equal(c.at(-1), x.length);
  for (let i = 1; i < c.length; i++) assert.ok(c[i] > c[i - 1] && c[i] - c[i - 1] <= 30 * rate);
});
test("short audio is one piece", () => assert.deepEqual(quietCuts(talk(5), rate, 30), [0, 5 * rate]));
test("silence is skipped, soft speech is not", () => {
  assert.equal(isSilent(new Float32Array(rate), rate), true);
  assert.equal(isSilent(talk(1).map(v => v * 0.01), rate), false);
  const click = new Float32Array(rate * 10); click.set(talk(1).slice(0, 3200).map(v => v * 0.02), rate * 5);
  assert.equal(isSilent(click, rate), false);
});

// ---- report check: correct reports must pass clean ----
const clean = [
  ["งบ 5 ล้านบาท", "งบประมาณห้าล้านบาทค่ะ"],
  ["งบ 2.5 ล้านบาท", "ใช้ไปสองล้านห้า"],
  ["งบ 2,500,000 บาท", "ใช้ไปสองจุดห้าล้าน"],
  ["ค่าใช้จ่าย 12,000 บาท", "จ่ายไปหมื่นสอง"],
  ["ค่าใช้จ่าย 350 บาท", "สามร้อยห้าสิบบาท"],
  ["เพิ่มขึ้น 15%", "เพิ่มขึ้นสิบห้าเปอร์เซ็นต์"],
  ["เพิ่มขึ้น 21%", "เพิ่มขึ้นยี่สิบเอ็ดเปอร์เซ็นต์"],
  ["ประชุมวันที่ 15/01/2570", "นัดวันที่สิบห้า มกราคม 2027"],
  ["ปี 2569", "ปีหกเก้า ปี 69 นะ"],
  ["รอบ 1.5 ปี", "ประมาณปีครึ่ง หนึ่งจุดห้าปี"],
  ["มี 3 ประเด็นหลัก", "เรื่องแรกคือ risk"],
  ["Budget 25%", "twenty five percent"],
  ["Cost 3 million", "three million baht"],
  ["ยอด ๑๒๐ ราย", "120 ราย"],
  ["คุณสมชายรับผิดชอบ", "พี่สมชายช่วยดูให้หน่อย"],
  ["คุณภาพงานดี และคุณสมบัติครบ", "งานดีมาก"],
  ["ใช้ระบบ PowerBI", "ทำใน Power BI"],
  ["## Overview\nประชุมเรื่อง KPI (00:00)\n## Decisions\n- None\n| Task | Owner | Due date |\n|---|---|---|\n| 1 | ทำ KPI | - |", "คุยเรื่อง KPI"],
  ["## 1. สรุป\n1. หัวข้อแรก\n12. หัวข้อสิบสอง", "คุยกันทั่วไป"]
];
for (const [report, said] of clean) test("clean: " + report, () => assert.deepEqual(flagged(report, said), []));

// ---- report check: invented details must be caught ----
const invented = [
  ["งบ 8 ล้านบาท", "งบประมาณห้าล้านบาท", "8 ล้าน"],
  ["ลดลง 45%", "ลดลงเยอะมาก", "45%"],
  ["กำหนดส่ง 28 กุมภาพันธ์", "กำหนดส่งสิ้นเดือนกุมภาพันธ์", "28"],
  ["ภายใน 7 วัน", "ทำให้เร็วที่สุด", "7"],
  ["งบ 50 ล้านบาท", "งบ 5 ล้านบาท", "50 ล้าน"],
  ["มอบหมายให้ Deloitte ตรวจสอบระบบทั้งหมดของบริษัท", "หาที่ปรึกษามาตรวจสอบ", "Deloitte"],
  ["คุณวิภาเป็นผู้รับผิดชอบ", "ใครสักคนต้องรับไป", "คุณวิภา"],
  ["ตกลงตามนี้ (45:10)", "ตกลงตามนี้", "45:10"]
];
for (const [report, said, want] of invented) test("caught: " + report, () => { const f = flagged(report, said); assert.ok(f.some(x => x.startsWith(want)), "got " + JSON.stringify(f)); });
console.log(n + " checks passed");
