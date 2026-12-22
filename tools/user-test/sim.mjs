// Stand-ins for the microphone, OpenAI and Groq, so MIA can be tested like a
// real user without spending any OpenAI credit or Groq quota.
//
// The fake microphone plays two tones that encode the current second. The fake
// speech services decode the audio MIA really sent and answer with one word per
// second they heard ("w0042"). So a gap, a mix-up or a repeat in the final
// transcript is a real fault in MIA's recording or uploading, not a guess.
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";

export const CODES = 3700;           // seconds the tone code can tell apart
const RATE = 16000;
const f1 = k => 400 + 25 * (k % 61);           // 400 .. 1900 Hz
const f2 = k => 2300 + 40 * Math.floor(k / 61); // 2300 .. 4700 Hz

// Writes a WAV of `seconds` coded seconds.
export function toneWav(file, seconds, { silent = false, level = 0.25 } = {}) {
  if (fs.existsSync(file)) return file;
  const n = seconds * RATE, buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(RATE, 24); buf.writeUInt32LE(RATE * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write("data", 36); buf.writeUInt32LE(n * 2, 40);
  if (!silent) for (let i = 0; i < n; i++) {
    const k = Math.floor(i / RATE), t = (i % RATE) / RATE;
    const v = Math.sin(2 * Math.PI * f1(k) * t) + Math.sin(2 * Math.PI * f2(k) * t);
    buf.writeInt16LE(Math.round(v / 2 * level * 32767), 44 + i * 2);
  }
  fs.writeFileSync(file, buf);
  return file;
}

function goertzel(x, from, n, f) {
  const c = 2 * Math.cos(2 * Math.PI * f / RATE);
  let a = 0, b = 0;
  for (let i = from; i < from + n; i++) { const s = x[i] + c * a - b; b = a; a = s; }
  return a * a + b * b - c * a * b;
}
// Which coded seconds are in this audio, in order: [{ k, at }]
function decodeTones(x) {
  const N = 1600, hits = [];
  for (let p = 0; p + N <= x.length; p += N) {
    let e = 0; for (let i = p; i < p + N; i++) e += x[i] * x[i];
    if (e / N < 1e-5) continue;
    const best = (count, f) => { let bi = -1, bv = 0; for (let j = 0; j < count; j++) { const v = goertzel(x, p, N, f(j)); if (v > bv) { bv = v; bi = j; } } return [bi, bv / (e * N / 2)]; };
    const [lo, q1] = best(61, j => 400 + 25 * j), [hi, q2] = best(61, j => 2300 + 40 * j);
    if (q1 < 0.2 || q2 < 0.2) continue;
    const k = hi * 61 + lo, last = hits[hits.length - 1];
    if (last && last.k === k) last.n++; else hits.push({ k, at: p / RATE, n: 1 });
  }
  return hits.filter(h => h.n >= 3);
}
function toPcm(bytes) {
  if (bytes.slice(0, 4).toString() === "RIFF" && bytes.readUInt32LE(24) === RATE && bytes.readUInt16LE(22) === 1) {
    const n = Math.floor((bytes.length - 44) / 2), x = new Float32Array(n);
    for (let i = 0; i < n; i++) x[i] = bytes.readInt16LE(44 + i * 2) / 32768;
    return x;
  }
  const f = path.join(os.tmpdir(), "mia-up-" + process.pid + "-" + Math.random().toString(36).slice(2));
  fs.writeFileSync(f, bytes);
  try {
    const raw = execFileSync("ffmpeg", ["-v", "quiet", "-i", f, "-ac", "1", "-ar", String(RATE), "-f", "s16le", "-"], { maxBuffer: 1 << 29 });
    const x = new Float32Array(raw.length >> 1); for (let i = 0; i < x.length; i++) x[i] = raw.readInt16LE(i * 2) / 32768;
    return x;
  } finally { fs.unlinkSync(f); }
}
const word = k => "นาทีw" + String(k).padStart(4, "0") + "ครับ";   // about as long as a second of Thai speech
export const words = text => [...String(text).matchAll(/w(\d{4})/g)].map(m => +m[1]);
export const ranges = list => { const s = [...new Set(list)].sort((a, b) => a - b), out = []; for (const k of s) { const r = out[out.length - 1]; if (r && k === r[1] + 1) r[1] = k; else out.push([k, k]); } return out; };
const rangeText = list => ranges(list).map(r => "c" + r[0] + "_" + r[1]).join(" ");
export const covered = text => [...String(text).matchAll(/c(\d+)_(\d+)/g)].flatMap(m => { const o = []; for (let k = +m[1]; k <= +m[2]; k++) o.push(k); return o; });

function multipart(buf, type) {
  const b = Buffer.from("--" + /boundary=(.+)$/.exec(type)[1]), out = {};
  let p = buf.indexOf(b);
  while (p >= 0) {
    const next = buf.indexOf(b, p + b.length); if (next < 0) break;
    const part = buf.subarray(p + b.length + 2, next - 2), h = part.indexOf("\r\n\r\n");
    const name = /name="([^"]+)"/.exec(part.subarray(0, h).toString())[1], val = part.subarray(h + 4);
    (out[name] = out[name] || []).push(name === "file" ? val : val.toString());
    p = next;
  }
  return out;
}

// Groq's free limits as published in Dec 2026, per model.
const LIMITS = { rpm: 10, rpd: 100, tpm: 8000, tpd: 200000, ash: 1800, asd: 7200 };
export const GROQ_KEY = "gsk_" + "TESTONLYnotarealkey00000000".padEnd(40, "0");
export const OPENAI_KEY = "sk-TESTONLY-not-a-real-key-0000";
const GROQ_MODELS = ["whisper-large-v3", "whisper-large-v3-turbo", "openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"];

// `is` is changed by a scenario while MIA runs, e.g. services.is.groqDown = true.
export function fakeServices({ limits = true } = {}) {
  const is = {
    offline: false,          // nothing answers (connection cut)
    groqDown: false, openaiDown: false,   // that service can't be reached
    groqStatus: 0,           // e.g. 500, 403
    openaiStatus: 0, openaiNoCredit: false, openaiNoCors: false,
    groqKeyBad: false, kind: "meeting", dense: 0 /* extra text per second, so minutes of talk pass quickly */, report: null, delay: 150, reportDelay: 1200
  };
  const log = [], used = {};
  // Like Groq: says exactly how long until there is room again.
  function limited(model, tokens, sec) {
    if (!limits) return "";
    const day = 86400000, one = () => 1, now = Date.now();
    const over = (ms, max, need, f, what) => {
      const u = (used[model] || []).filter(x => x.at > now - ms);
      let sum = u.reduce((a, x) => a + f(x), 0) + need;
      if (sum <= max) return "";
      let till = now; for (const x of u) { if (sum <= max) break; sum -= f(x); till = x.at + ms; }
      return "Rate limit reached for model in " + what + ". Please try again in " + ((till - now) / 1000 + 0.1).toFixed(2) + "s.";
    };
    return over(day, LIMITS.rpd, 1, one, "requests per day (RPD)") || over(60000, LIMITS.rpm, 1, one, "requests per minute (RPM)")
      || (sec && (over(3600000, LIMITS.ash, sec, u => u.sec, "seconds of audio per hour (ASH)") || over(day, LIMITS.asd, sec, u => u.sec, "seconds of audio per day (ASD)")))
      || (tokens && (over(60000, LIMITS.tpm, tokens, u => u.tokens, "tokens per minute (TPM)") || over(day, LIMITS.tpd, tokens, u => u.tokens, "tokens per day (TPD)"))) || "";
  }
  function brain(system, user) {
    if (/^You fix a speech-to-text/.test(system)) return user;
    if (/^Classify/.test(system)) return is.kind;
    const seen = rangeText([...words(user), ...covered(user)]);
    if (/^You take notes/.test(system)) return "- [Budget] DECISION: approve the plan (00:05) " + seen + "\n- [Audit] ACTION: Somchai sends the KRI list by Friday (00:08)\n" + Array.from({ length: 9 + is.dense * 2 }, (_, i) => "- [หัวข้อ " + i + "] รายละเอียดที่คุยกันเรื่องความเสี่ยงและงบประมาณของโครงการ (00:0" + i + ")").join("\n");
    if (is.report) return is.report;
    const en = /Write in English/.test(system);
    return ["## Overview", (en ? "A risk committee meeting." : "การประชุมคณะกรรมการบริหารความเสี่ยง") + " " + seen, "## Key points", "### Budget", "- " + (en ? "Budget is 12 million baht" : "งบประมาณ 12 ล้านบาท") + " (00:03)",
      "## Decisions", "- " + (en ? "Approve the plan" : "อนุมัติแผน ERM ปี 2570") + " (00:05)", "## Action items", "| Task | Owner | Due date |", "|---|---|---|", "| " + (en ? "Send KRI list" : "ส่งรายการ KRI") + " | Somchai | Friday |", "| " + (en ? "Review fraud cases" : "ทบทวนเคส fraud") + " | [verify] | - |",
      "## Open issues", "- None", "## Risks raised", "- Vendor delay → late launch → backup vendor (00:07)"].join("\n");
  }
  async function handle(req, res, body) {
    const host = String(req.headers.host).split(":")[0], groq = host === "api.groq.com", url = req.url;
    const cors = !(is.openaiNoCors && !groq) ? { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*, authorization, content-type", "Access-Control-Allow-Methods": "*" } : {};
    const send = (code, data, extra) => { res.writeHead(code, { "Content-Type": "application/json", ...cors, ...extra }); res.end(JSON.stringify(data)); };
    if (is.offline || (groq ? is.groqDown : is.openaiDown)) return req.socket.destroy();
    if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
    const fail = (code, message, extra) => { log.push({ at: Date.now(), host, url, code }); send(code, { error: { message, ...extra } }); };
    const auth = req.headers.authorization || "";
    if (auth !== "Bearer " + (groq ? GROQ_KEY : OPENAI_KEY) || (groq && is.groqKeyBad)) return fail(401, "Invalid API Key");
    const forced = groq ? is.groqStatus : is.openaiStatus;
    if (forced) return fail(forced, "Simulated error " + forced);
    if (url.endsWith("/models")) return send(200, { data: (groq ? GROQ_MODELS : ["gpt-transcribe", "gpt-5"]).map(id => ({ id })) });
    if (!groq && is.openaiNoCredit) return fail(429, "You exceeded your current quota, please check your plan and billing details.", { code: "insufficient_quota", type: "insufficient_quota" });
    if (url.endsWith("/audio/transcriptions")) {
      const f = multipart(body, req.headers["content-type"]), model = f.model[0];
      let x; try { x = toPcm(f.file[0]); } catch { return fail(400, "could not process file - is it a valid media file?"); }
      const sec = Math.max(10, x.length / RATE);
      if (f.file[0].length > 25e6) return fail(413, "File too large");
      if (groq) { const l = limited(model, 0, sec); if (l) return fail(429, l); }
      (used[model] = used[model] || []).push({ at: Date.now(), tokens: 0, sec });
      const hits = decodeTones(x);
      log.push({ at: Date.now(), host, url, code: 200, model, sec: x.length / RATE });
      await new Promise(r => setTimeout(r, is.delay));
      if (!groq) return send(200, { text: hits.map(h => word(h.k) + "รายละเอียดที่คุยกัน".repeat(is.dense)).join(" ") });
      const segs = [];
      for (const h of hits) { const s = segs[segs.length - 1]; if (s && s.n < 6) { s.text += " " + word(h.k); s.n++; } else segs.push({ start: h.at, text: word(h.k), n: 1, no_speech_prob: 0.01, avg_logprob: -0.2 }); }
      return send(200, { text: segs.map(s => s.text).join(" "), segments: segs });
    }
    if (url.endsWith("/chat/completions")) {
      const b = JSON.parse(body), system = b.messages[0].content, user = b.messages[1].content;
      const tokens = Math.round((system.length / 4 + user.length / 2.5) + (b.max_completion_tokens || 0));
      if (groq) {
        if (limits && tokens > LIMITS.tpm) return fail(413, "Request too large for model in tokens per minute (TPM): Limit " + LIMITS.tpm + ", Requested " + tokens);
        const l = limited(b.model, tokens, 0); if (l) return fail(429, l);
      }
      const out = brain(system, user), spent = Math.round(system.length / 4 + user.length / 2.5 + out.length / 2.5);
      (used[b.model] = used[b.model] || []).push({ at: Date.now(), tokens: spent, sec: 0 });
      log.push({ at: Date.now(), host, url, code: 200, model: b.model, tokens: spent, use: system.slice(0, 22) });
      await new Promise(r => setTimeout(r, /corporate secretary|note-taker|observation|skilled writer/.test(system) ? is.reportDelay : is.delay));
      return send(200, { choices: [{ message: { content: out }, finish_reason: "stop" }], usage: { total_tokens: spent } });
    }
    fail(404, "Not simulated: " + url);
  }
  return { is, log, used, handle };
}

export const APP_HOST = "panguess.github.io", APP_PATH = "/MIA-Meeting-Intelligence/";
const TYPES = { html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", webmanifest: "application/manifest+json", svg: "image/svg+xml", png: "image/png", woff2: "font/woff2" };

export function certificate(dir) {
  const key = path.join(dir, "key.pem"), cert = path.join(dir, "cert.pem");
  if (!fs.existsSync(cert)) execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "30", "-subj", "/CN=mia-test"], { stdio: "ignore" });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}
// One HTTPS server for the app files and both services. site.dir can be changed
// while running, to test an update from an older version.
export async function startServer(tmp, site, services) {
  const server = https.createServer(certificate(tmp), (req, res) => {
    const parts = []; req.on("data", d => parts.push(d)); req.on("error", () => {});
    req.on("end", async () => {
      try {
        const host = String(req.headers.host).split(":")[0];
        if (host !== APP_HOST) return await services.handle(req, res, Buffer.concat(parts));
        if (services.is.offline) return req.socket.destroy();
        let f = decodeURIComponent(req.url.split("?")[0]).replace(APP_PATH, "") || "index.html";
        f = path.join(site.dir, path.normalize("/" + f));
        if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { "Content-Type": TYPES[f.split(".").pop()] || "application/octet-stream", "Cache-Control": "no-store" });
        res.end(fs.readFileSync(f));
      } catch (e) { console.error("simulator error:", e); try { res.writeHead(500); res.end(); } catch {} }
    });
  });
  server.on("tlsClientError", () => {});
  await new Promise(ok => server.listen(0, "127.0.0.1", ok));
  return { port: server.address().port, close: () => { server.closeAllConnections(); server.close(); } };
}
