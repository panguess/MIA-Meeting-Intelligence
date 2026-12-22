// Accuracy helpers, kept free of the page so they can be tested on their own
// (tools/accuracy). Two jobs:
//   1. Cut long audio where nobody is speaking, never in the middle of a word.
//   2. Check a finished report against the transcript, and point out numbers,
//      names and times that nobody is on record as saying.
(root => {
  "use strict";

  // ---------- 1. Cutting audio ----------
  // Start positions of the pieces, plus the end. Each cut is the quietest
  // moment (0.3 s) in the last `search` seconds before a piece gets too long.
  function quietCuts(samples, rate, maxSec, search = Math.min(8, maxSec / 3)) {
    const max = Math.round(maxSec * rate), frame = Math.round(rate * 0.02), span = 15;
    const cuts = [0];
    let start = 0;
    while (samples.length - start > max) {
      const from = start + max - Math.round(search * rate);
      const n = Math.floor((start + max - from) / frame);
      const power = new Float64Array(n);
      for (let f = 0; f < n; f++) {
        let sum = 0;
        for (let i = from + f * frame, end = i + frame; i < end; i++) sum += samples[i] * samples[i];
        power[f] = sum;
      }
      let sum = 0, best = Infinity, at = n - 1;
      for (let f = 0; f < n; f++) {
        sum += power[f];
        if (f >= span) sum -= power[f - span];
        // On a tie the later moment wins, so pieces stay long.
        if (f >= span - 1 && sum <= best) { best = sum; at = f; }
      }
      start = from + Math.round((at - (span - 1) / 2) * frame);
      cuts.push(start);
    }
    cuts.push(samples.length);
    return cuts;
  }
  // True only when even the loudest 0.1 s is far below soft speech (a muted
  // mic or an empty room). Transcribers tend to invent words for such audio.
  // gain: how much the piece was already amplified.
  function isSilent(samples, rate, gain = 1) {
    const size = Math.round(rate * 0.1), limit = 0.001 * gain;
    for (let s = 0; s < samples.length; s += size) {
      const end = Math.min(samples.length, s + size);
      let sum = 0;
      for (let i = s; i < end; i++) sum += samples[i] * samples[i];
      if (Math.sqrt(sum / (end - s)) > limit) return false;
    }
    return true;
  }

  // ---------- 2. Checking the report ----------
  const DIGIT = { "ศูนย์": 0, "หนึ่ง": 1, "เอ็ด": 1, "สอง": 2, "ยี่": 2, "สาม": 3, "สี่": 4, "ห้า": 5, "หก": 6, "เจ็ด": 7, "แปด": 8, "เก้า": 9 };
  const SCALE = { "สิบ": 10, "ร้อย": 100, "พัน": 1000, "หมื่น": 1e4, "แสน": 1e5, "ล้าน": 1e6 };
  const EN = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
  const EN_SCALE = { hundred: 100, thousand: 1000, k: 1000, million: 1e6, m: 1e6, mb: 1e6, billion: 1e9 };
  const MONTHS = [["มกราคม", "ม.ค.", "january", "jan"], ["กุมภาพันธ์", "ก.พ.", "february", "feb"], ["มีนาคม", "มี.ค.", "march", "mar"], ["เมษายน", "เม.ย.", "april", "apr"], ["พฤษภาคม", "พ.ค.", "may"], ["มิถุนายน", "มิ.ย.", "june", "jun"], ["กรกฎาคม", "ก.ค.", "july", "jul"], ["สิงหาคม", "ส.ค.", "august", "aug"], ["กันยายน", "ก.ย.", "september", "sep"], ["ตุลาคม", "ต.ค.", "october", "oct"], ["พฤศจิกายน", "พ.ย.", "november", "nov"], ["ธันวาคม", "ธ.ค.", "december", "dec"]];
  const arabic = t => String(t).replace(/[๐-๙]/g, d => "๐๑๒๓๔๕๖๗๘๙".indexOf(d)).normalize("NFC");
  const noTimes = t => t.replace(/[[(]\s*\d{1,2}:\d{2}(?::\d{2})?(?:\s*[-–,]\s*\d{1,2}:\d{2}(?::\d{2})?)*\s*[\])]/g, " ");
  const near = (a, b) => Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));

  const THAI_WORD = new RegExp("(?:" + [...Object.keys(DIGIT), ...Object.keys(SCALE)].join("|") + "|จุด|ครึ่ง)", "g");
  // Values a run of Thai number words can stand for ("สองล้านห้า" is 2.5 million).
  function thaiValues(words) {
    const out = [];
    const whole = list => {
      let total = 0, section = 0, digit = null, last = 1;
      for (const w of list) {
        if (w in DIGIT) digit = digit == null ? DIGIT[w] : digit * 10 + DIGIT[w];
        else if (w === "ล้าน") { total = (total + section + (digit == null ? (section ? 0 : 1) : digit)) * 1e6; section = 0; digit = null; last = 1e6; }
        else if (w in SCALE) { section += (digit == null ? 1 : digit) * SCALE[w]; digit = null; last = SCALE[w]; }
      }
      const sum = total + section;
      out.push(sum + (digit || 0));
      if (digit != null && last > 10) out.push(sum + digit * last / 10);   // หมื่นสอง = 12,000
      return sum + (digit || 0);
    };
    // Also each part on its own, so a joined run never hides a number.
    const point = words.indexOf("จุด");
    if (point >= 0) {
      const left = whole(words.slice(0, point)), rest = words.slice(point + 1), digits = [];
      while (rest.length && rest[0] in DIGIT) digits.push(DIGIT[rest.shift()]);
      const v = left + Number("0." + (digits.join("") || 0));
      out.push(v);
      if (rest[0] in SCALE) out.push(v * SCALE[rest[0]]);
    } else if (words.includes("ครึ่ง")) {
      const i = words.indexOf("ครึ่ง"), v = i ? whole(words.slice(0, i)) : 0, before = SCALE[words[i - 1]] || 1;
      out.push(v + before / 2, 0.5, 50);
    } else whole(words);
    if (words.length > 1) for (let i = 1; i < words.length; i++) if (words[i] in SCALE) whole(words.slice(0, i));
    return out;
  }
  function wordValues(text) {
    const out = [];
    let run = [], end = -1, m;
    THAI_WORD.lastIndex = 0;
    const done = () => { if (run.length) out.push(...thaiValues(run)); run = []; };
    while ((m = THAI_WORD.exec(text))) {
      if (text.slice(end, m.index).trim() || end < 0) done();
      run.push(m[0]); end = m.index + m[0].length;
    }
    done();
    let total = 0, part = null;
    const flush = () => { if (part != null || total) out.push(total + (part || 0)); total = 0; part = null; };
    for (const w of text.toLowerCase().match(/[a-z]+|[^a-z\s-]+/g) || []) {
      if (w in EN) { if (part != null && part % 10 === 0 && part % 100 >= 20 && EN[w] < 10 || part != null && part % 100 === 0) part += EN[w]; else { flush(); part = EN[w]; } }
      else if (part != null && w === "hundred") part *= 100;
      else if (part != null && w in EN_SCALE && w.length > 2) { out.push(part); total += part * EN_SCALE[w]; part = null; }
      else if (w !== "and") flush();
    }
    flush();
    MONTHS.forEach((names, i) => { if (names.some(n => /[a-z]/.test(n) ? new RegExp("\\b" + n + "\\b", "i").test(text) : text.includes(n))) out.push(i + 1); });
    return out;
  }
  const NUM = /\d+(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g;
  const UNIT = /^\s*(สิบล้าน|ร้อยล้าน|พันล้าน|หมื่นล้าน|แสนล้าน|ล้าน|แสน|หมื่น|พัน|ร้อย|million|billion|thousand|MB|M|K)(?![a-z])/i;
  const unitOf = u => { u = u.toLowerCase(); if (u in EN_SCALE) return EN_SCALE[u]; let v = 1; for (const w of u.match(THAI_WORD) || []) v *= SCALE[w]; return v; };
  function numbers(text) {
    const out = [];
    for (const m of text.matchAll(NUM)) {
      const after = text.slice(m.index + m[0].length), u = after.match(UNIT);
      const value = Number(m[0].replace(/,/g, ""));
      out.push({ text: m[0], at: m.index, value, full: u ? value * unitOf(u[1]) : value, unit: u ? u[0] : "", after: after.slice(u ? u[0].length : 0), before: text.slice(Math.max(0, m.index - 12), m.index) });
    }
    return out;
  }

  // Headings and labels that belong to the report format, not to the meeting.
  const FORMAT = new Set(("overview key points decisions decision action actions item items open issues issue risks risk raised task owner due date none verify summary facts findings by area follow ups up questions detail topic updated later clarified high medium low severity impact mitigation what to do next q a qa n tbd the and of for in on with is are was were be this that meeting minutes").split(" "));
  const TITLE = /(?:คุณ|นาย|นางสาว|นาง|พี่|น้อง)\s*(?=[ก-ฮเ-ไ])/g;
  const NOT_NAME = /^(?:ภาพ|สมบัติ|ค่า|ธรรม|วุฒิ|ลักษณะ|ประโยชน์|หมอ|ครู|จ้าง|ทุน|หน้า|ใหม่|เลี้ยง|ชาย|สาว)/;
  const MEASURE = /^\s*(?:%|เปอร์เซ็นต์|percent|บาท|baht|THB|USD|ดอลลาร์|วัน|สัปดาห์|เดือน|ปี|ชั่วโมง|นาที|คน|ราย|สาขา|days?|weeks?|months?|years?|hours?|people)/i;
  const secs = t => t.split(":").reduce((a, x) => a * 60 + Number(x), 0);

  // What the report says that the transcript does not. Returns
  // [{ text, kind: "number" | "name" | "time" }]. This compares words; it can't
  // judge meaning, so an empty list doesn't prove the report is right.
  // Rather than cry wolf, small counts ("3 topics") are not reported.
  function checkReport(report, transcript) {
    const src = arabic(transcript || ""), rep = arabic(report || "");
    if (!src.trim() || !rep.trim()) return [];
    const found = new Map();
    const add = (text, kind) => { const k = kind + text.toLowerCase(); if (!found.has(k)) found.set(k, { text, kind }); };

    const said = noTimes(src), body = noTimes(rep)
      .replace(/^\s*(?:#{1,4}\s*)?\d{1,2}[.)]\s+/gm, "").replace(/^\s*\|\s*\d{1,3}\s*\|/gm, "|");
    const known = [...numbers(said).flatMap(n => [n.value, n.full]), ...wordValues(said)];
    const has = v => known.some(k => near(k, v));
    for (const n of numbers(body)) {
      const v = n.full;
      if (has(v) || !n.unit && n.value > 2400 && n.value < 2700 && has(v - 543) || !n.unit && n.value > 1900 && n.value < 2200 && has(v + 543)) continue;
      // Two-digit years: ปี 69 = 2569, ปี 26 = 2026.
      if (!n.unit && n.value > 1900 && n.value < 2700 && /ปี/.test(said) && has(v % 100)) continue;
      if (!n.unit && n.value <= 10 && !MEASURE.test(n.after)) continue;
      add((n.text + n.unit + ((n.after.match(/^\s*%/) || [""])[0])).trim(), "number");
    }

    const latin = said.toLowerCase().replace(/[^a-z0-9]+/g, " "), joined = latin.replace(/ /g, "");
    // Capitalised words and abbreviations: people, companies, systems.
    const plain = body.split("\n").filter(l => !/^\s*#/.test(l)).join("\n");
    const thaiReport = (plain.match(/[ก-๙]/g) || []).length > plain.length * 0.2;
    if (thaiReport) {
      for (const m of plain.matchAll(/[A-Za-z][A-Za-z0-9&'’.-]*[A-Za-z0-9]/g)) {
        const w = m[0], low = w.toLowerCase().replace(/[^a-z0-9]+/g, "");
        if (!/[A-Z]/.test(w) || FORMAT.has(low) || joined.includes(low)) continue;
        if (MONTHS.some(x => x.includes(low))) continue;
        add(w, "name");
      }
      const thaiSaid = said.replace(/\s+/g, "");
      for (const m of plain.matchAll(TITLE)) {
        const name = plain.slice(m.index + m[0].length).match(/^[ก-๙]+/);
        if (!name || NOT_NAME.test(name[0]) || /[ก-๙]$/.test(plain.slice(0, m.index)) && m[0].trim() !== "คุณ") continue;
        if (thaiSaid.includes(name[0].slice(0, 4))) continue;
        add(m[0].trim() + name[0].slice(0, 12), "name");
      }
    }

    const stamps = [...src.matchAll(/^\[(\d{1,2}:\d{2}(?::\d{2})?)\]/gm)].map(m => secs(m[1]));
    if (stamps.length) {
      const end = Math.max(...stamps) + 125;   // the last line can be a whole piece long
      for (const m of rep.matchAll(/\((\d{1,2}:\d{2}(?::\d{2})?)\)/g)) if (secs(m[1]) > end) add(m[1], "time");
    }
    return [...found.values()];
  }

  root.MIAAccuracy = { quietCuts, isSilent, checkReport };
})(typeof window !== "undefined" ? window : globalThis);
