// A pretend person holding an iPhone-sized Chrome. Methods are things a person
// does (tap, speak, close the app), checks are things a person would notice.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { APP_HOST, APP_PATH, GROQ_KEY, OPENAI_KEY, fakeServices, startServer, words, ranges } from "./sim.mjs";
const require = createRequire(import.meta.url);
let pw; try { pw = require("playwright"); } catch { pw = require("/opt/node22/lib/node_modules/playwright"); }
export const { chromium, devices } = pw;
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const URL_APP = "https://" + APP_HOST + APP_PATH;

export class Person {
  // The two AI services (and the app itself, unless live) always come from this
  // computer: they skip any proxy and are mapped to the local stand-in server.
  // opts: wav, live (use the published site), web (folder with the app), device,
  //       keys: "both" | "groq" | "none", piece: seconds per background piece
  static async open(name, opts) {
    const p = new Person();
    Object.assign(p, { name, opts, dir: path.join(opts.tmp, name), found: [], errors: [], notes: [], shots: 0, dialogs: [], answers: [] });
    fs.rmSync(p.dir, { recursive: true, force: true }); fs.mkdirSync(p.dir, { recursive: true });
    p.services = fakeServices(opts); p.is = p.services.is;
    p.site = { dir: opts.web };
    p.server = await startServer(opts.tmp, p.site, p.services);
    await p.launch();
    return p;
  }
  async launch() {
    const { opts } = this, proxy = process.env.HTTPS_PROXY;
    const hosts = ["api.openai.com", "api.groq.com", ...(opts.live ? [] : [APP_HOST])];
    this.ctx = await chromium.launchPersistentContext(path.join(this.dir, "phone"), {
      ...devices[opts.device || "iPhone 15"], defaultBrowserType: undefined, headless: true, acceptDownloads: true, ignoreHTTPSErrors: true,
      permissions: ["microphone", "clipboard-read", "clipboard-write"],
      env: { ...process.env, LC_ALL: "C.UTF-8" },   // so files with Thai names can be picked
      ...(proxy ? { proxy: { server: proxy, bypass: hosts.join(",") } } : {}),
      args: ["--ignore-certificate-errors", "--use-fake-device-for-media-stream", "--use-file-for-fake-audio-capture=" + opts.wav,
        "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required",
        "--host-resolver-rules=" + hosts.map(h => "MAP " + h + ":443 127.0.0.1:" + this.server.port).join(",")]
    });
    this.ctx.setDefaultTimeout(15000);
    await this.ctx.addInitScript(({ g, o, piece, denied }) => {
      // Remember the microphone, so a phone call can be simulated.
      const get = navigator.mediaDevices && navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      window.__mics = []; if (get) navigator.mediaDevices.getUserMedia = async c => { if (denied) throw new DOMException("Permission denied", "NotAllowedError"); const s = await get(c); window.__mics.push(s); return s; };
      // This Chrome can't keep a screen on; an iPhone can.
      Object.defineProperty(navigator, "wakeLock", { value: { request: async () => Object.assign(new EventTarget(), { release: async () => {} }) } });
      window.__hidden = false;
      Object.defineProperty(document, "visibilityState", { get: () => window.__hidden ? "hidden" : "visible" });
      if (window.top !== window || localStorage.getItem("test-ready")) return;
      localStorage.setItem("test-ready", "1");
      if (g) localStorage.setItem("mia-groq-key", g);
      if (o) localStorage.setItem("mia-openai-key", o);
      if (piece) localStorage.setItem("mia-seg-seconds", String(piece));
    }, { g: opts.keys === "none" ? "" : GROQ_KEY, o: opts.keys === "both" ? OPENAI_KEY : "", piece: opts.piece || 0, denied: !!opts.micDenied });
    this.page = this.ctx.pages()[0] || await this.ctx.newPage();
    this.watch(this.page);
    await this.page.goto(URL_APP); await this.settled();
  }
  watch(page) {
    page.on("pageerror", e => this.errors.push("Page error: " + e.message));
    page.on("console", m => { if (m.type() === "error" && !/Failed to load resource|net::ERR|CORS policy/.test(m.text())) this.errors.push("Console: " + m.text()); });
    page.on("dialog", async d => { this.dialogs.push(d.message()); const a = this.answers.shift(); a === false ? await d.dismiss() : await d.accept(typeof a === "string" ? a : undefined); });
  }
  async settled() { await this.page.waitForFunction(() => window.MIAAgent && window.MIAAgent.state.db); await sleep(500); }
  // ---- what a person does ----
  tap(sel) { return this.page.locator(sel).first().click(); }
  async start() { await this.tap("#startButton"); await this.page.waitForSelector("body.is-recording"); this.startedAt = Date.now(); }
  async stop() { await this.tap("#stopButton"); this.stoppedAt = Date.now(); }
  async speak(sec) { await sleep(sec * 1000); }
  async phoneCall(sec) {           // iOS: the mic is taken and MIA leaves the screen
    await this.page.evaluate(() => { window.__hidden = true; document.dispatchEvent(new Event("visibilitychange")); window.__mics.at(-1).getAudioTracks()[0].dispatchEvent(new Event("mute")); });
    await sleep(sec * 1000);
    await this.page.evaluate(() => { window.__hidden = false; document.dispatchEvent(new Event("visibilitychange")); });
  }
  async reopen() {   // swipe the app away and open it again
    await this.ctx.close(); await this.launch();
  }
  async noInternet(off) { this.is.offline = off; await this.ctx.setOffline(off); }
  // ---- what a person sees ----
  text(sel) { return this.page.locator(sel).first().innerText(); }
  seen(sel) { return this.page.locator(sel).first().isVisible(); }
  jobs() { return this.page.evaluate(() => window.MIAAgent.state.jobs.map(({ audio, ...j }) => j)); }
  recordings() { return this.page.locator("#records .record").count(); }
  async report(sec = 60, n = 1) {   // waits for n finished reports; returns seconds waited
    const t0 = Date.now();
    await this.page.waitForFunction(n => window.MIAAgent.state.jobs.filter(j => j.minutes && j.status === "done").length >= n, n, { timeout: sec * 1000 })
      .catch(async () => { throw new Error("No report after " + sec + " s. Jobs: " + JSON.stringify((await this.jobs()).map(j => [j.status, j.step, j.error, Math.round(j.progress)]))); });
    return (Date.now() - t0) / 1000;
  }
  async shot(label) { const f = path.join(this.dir, String(++this.shots).padStart(2, "0") + "-" + label + ".png"); await this.page.screenshot({ path: f }); return f; }
  async diag() { return this.page.evaluate(() => JSON.parse(localStorage.getItem("mia-diag") || "[]")); }
  // ---- checks: every failed one is a finding ----
  check(ok, what, detail) { this.notes.push((ok ? "ok    " : "FAIL  ") + what + (!ok && detail !== undefined ? " — " + detail : "")); if (!ok) this.found.push(what + (detail !== undefined ? " — " + detail : "")); return !!ok; }
  // Every second that was spoken must be in the transcript, once and in order.
  checkWords(transcript, spokenSec, { slack = 3, what = "Transcript has every second that was said" } = {}) {
    const w = words(transcript), uniq = [...new Set(w)], missing = [];
    const lo = Math.min(...w), hi = Math.max(...w);
    for (let k = lo; k <= hi; k++) if (!uniq.includes(k)) missing.push(k);
    this.check(w.length && uniq.length >= spokenSec - slack && missing.length <= Math.max(1, spokenSec * 0.005), what, uniq.length + " of about " + Math.round(spokenSec) + " s; heard " + ranges(w).map(r => r.join("-")).join(", "));
    const back = w.filter((k, i) => i && k < w[i - 1]).length, twice = w.length - uniq.length;
    this.check(!back, "Transcript is in the right order", back + " jumps back");
    this.check(twice <= Math.max(2, spokenSec / 8), "Nothing is repeated", twice + " repeats");
  }
  async close() {
    if (this.errors.length) this.check(false, "No errors inside the app", [...new Set(this.errors)].join(" | ").slice(0, 500));
    await this.ctx.close().catch(() => {}); this.server.close();
  }
}
