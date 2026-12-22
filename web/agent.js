// MIA Agent: turn any audio file into a transcript and meeting minutes.
// This file holds the Agent screens and the job list. Jobs (audio + text) are
// kept in IndexedDB on this iPhone. The transcription step is plugged in
// with Groq's free tier (see GROQ below). Nothing runs until the user adds a key.
(() => {
  "use strict";

  const DB_NAME = "mia-agent";
  const STORE = "jobs";
  const MAX_AUDIO_BYTES = 500 * 1024 * 1024;

  const MINUTES_PROMPT = [
    "Summarise this recording (Thai with English terms; machine transcript with [mm:ss] times, so ignore filler and recognition errors).",
    "First decide what it is: a MEETING, a lecture/class/briefing/presentation, FIELD NOTES, or something else.",
    "Meeting: write formal minutes with ## Overview, ## Key points (grouped by agenda topic), ## Decisions, ## Action items (table: Task | Owner | Due date), ## Open issues, ## Risks raised (risk → impact → mitigation).",
    "Lecture or presentation: one sentence on what it is, a table of key facts (numbers, dates, scores, scope), then numbered sections by topic, tables where items share attributes, and ## What to do next.",
    "Field notes (one person dictating observations on site, e.g. a stock count): an observation report with ## Summary, ## Key facts (table), ## Findings by area, ## Issues & risks (table), ## Follow-ups (table). Merge repeats into one entry per area/item; latest info wins, noted 'updated (mm:ss)'.",
    "Anything else: infer the best report structure for its purpose.",
    "Organise by TOPIC, not time order: if a topic comes back later, put it under that topic and keep both times. If something is later corrected or contradicted, keep the final version and note 'later clarified (mm:ss)'.",
    "Add (mm:ss) source times to key points. Write in the transcript's language; keep English terms in English. Use only facts from the transcript; write [verify] for anything unclear.",
    "",
    "Transcript:"
  ].join("\n");

  // ---------- Groq (free tier) ----------
  // Speech-to-text: whisper-large-v3. Minutes: openai/gpt-oss-120b.
  // Free limits (checked 22 Dec 2026, cut that month), PER MODEL: 10 requests a
  // minute, 100 requests a day; Whisper 1,800 audio seconds an hour and 7,200 a
  // day; text models 8K tokens a minute and 200K a day. So a 1-hour meeting
  // needs a second Whisper and a second text model as overflow, and the main
  // text model keeps part of its daily budget for the report itself.
  // The API key is kept only in this browser (localStorage).
  const GROQ = "https://api.groq.com/openai/v1";
  // ---------- Models: keep up with new free models automatically ----------
  // The ONE place to update preferences. Each provider's model list is read
  // once a day; the first rule that matches an available model wins, and
  // within a rule the newest-looking id (highest version) wins. If nothing
  // matches or the list can't be read, the safe default is used.
  const MODEL_PREFS = {
    groqStt: { def: "whisper-large-v3", rules: [/^whisper-large-v\d+$/i, /^whisper-large/i] },
    groqLlm: { def: "openai/gpt-oss-120b", rules: [/^openai\/gpt-oss.*-120b$/i, /^openai\/gpt-oss/i] },
    // Overflow models: their free limits are counted separately.
    groqSttAlt: { def: "whisper-large-v3-turbo", rules: [/^whisper-large-v\d+-turbo$/i] },
    groqAlt: { def: "qwen/qwen3.8-27b", rules: [/^qwen\/qwen[\d.]+-\d+b$/i] },
    // Report brain when the user turns on "OpenAI for reports": newest
    // flagship GPT (never -pro, which is far more expensive).
    openaiLlm: { def: "gpt-5", rules: [/^gpt-\d+(\.\d+)?$/i, /^gpt-\d+(\.\d+)?-chat-latest$/i] },
    openai: { def: "gpt-transcribe", rules: [/^gpt-transcribe$/i, /^gpt-[\w.]*transcribe$/i, /^gpt-4o-transcribe$/i] }
  };
  // Size tags like -120b or -20b are not versions, so they are ignored.
  const verKey = id => (id.replace(/\d+(?:\.\d+)?b\b/gi, "").match(/\d+(?:\.\d+)?/g) || []).map(Number);
  const newer = (a, b) => { const x = verKey(a), y = verKey(b); for (let i = 0; i < Math.max(x.length, y.length); i++) { if ((x[i] || 0) !== (y[i] || 0)) return (y[i] || 0) - (x[i] || 0); } return b.localeCompare(a); };
  function pickModel(kind, ids) {
    const pref = MODEL_PREFS[kind];
    for (const rule of pref.rules) {
      const hits = ids.filter(id => rule.test(id)).sort(newer);
      if (hits.length) return hits[0];
    }
    return pref.def;
  }
  const models = (() => { try { return JSON.parse(localStorage.getItem("mia-models") || "{}"); } catch { return {}; } })();
  const useModel = kind => models[kind] || MODEL_PREFS[kind].def;
  function dropModel(kind) { delete models[kind]; try { localStorage.setItem("mia-models", JSON.stringify(models)); } catch {} renderModels(); }
  async function listIds(url, key) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 15000);
    try {
      const res = await fetch(url, { headers: { Authorization: "Bearer " + key }, signal: ctl.signal });
      if (!res.ok) return null;
      const data = await res.json();
      return (data.data || []).map(m => m.id).filter(Boolean);
    } catch { return null; } finally { clearTimeout(t); }
  }
  async function refreshModels(force) {
    if (!force && models.at && Date.now() - models.at < 24 * 3600 * 1000) return;
    const tasks = [];
    if (getKey()) tasks.push(listIds(GROQ + "/models", getKey()).then(ids => { if (ids) { models.groqStt = pickModel("groqStt", ids); models.groqLlm = pickModel("groqLlm", ids); models.groqSttAlt = pickModel("groqSttAlt", ids); models.groqAlt = pickModel("groqAlt", ids); models.groqIds = ids; } }));
    if (getOpenAIKey()) tasks.push(listIds(OPENAI + "/models", getOpenAIKey()).then(ids => { if (ids && ids.length) { models.openai = pickModel("openai", ids); models.openaiLlm = pickModel("openaiLlm", ids); } }));
    await Promise.all(tasks);
    models.at = Date.now();
    try { localStorage.setItem("mia-models", JSON.stringify(models)); } catch {}
    renderModels();
  }
  function renderModels() {
    const el = document.getElementById("modelNote");
    if (!el) return;
    const parts = ["Speech: " + useModel("groqStt"), "Reports: " + reportModel()];
    if (getOpenAIKey()) parts.push("OpenAI: " + useModel("openai"));
    if (getOpenAIKey() && brainOn()) parts.push("Reports: " + useModel("openaiLlm"));
    el.textContent = "Models in use (updated automatically): " + parts.join(" · ");
  }
  const PART_SECONDS = 300;
  const DIRECT_UPLOAD_MAX = 24 * 1024 * 1024;
  const KEY_NAME = "mia-groq-key";
  const ONE_SHOT_CHARS = 7000;   // short meetings: one call, no per-part notes
  const NOTES_BATCH_CHARS = 8000;

  let memKey = "";   // still usable until MIA closes if the browser refuses to save it
  const savedKey = () => { try { return localStorage.getItem(KEY_NAME) || ""; } catch { return ""; } };
  const getKey = () => savedKey() || memKey;
  // True only if the key can be read back, so a failed save is never reported as "connected".
  const setKey = k => { memKey = k; try { k ? localStorage.setItem(KEY_NAME, k) : localStorage.removeItem(KEY_NAME); } catch {} keyCopy("readwrite", k); return savedKey() === k; };
  // A second copy of the key in IndexedDB (where the recordings are), still only
  // on this iPhone: if iOS drops localStorage, the key is put back at launch.
  function keyCopy(mode, k) {
    return new Promise(ok => {
      try {
        const req = indexedDB.open("mia-key", 1);
        req.onupgradeneeded = () => req.result.createObjectStore("key");
        req.onerror = () => ok("");
        req.onsuccess = () => {
          const db = req.result, end = v => { db.close(); ok(v); };
          try {
            const t = db.transaction("key", mode), st = t.objectStore("key");
            const q = mode === "readonly" ? st.get("groq") : k ? st.put(k, "groq") : st.delete("groq");
            t.oncomplete = () => end(mode === "readonly" ? q.result || "" : "");
            t.onerror = t.onabort = () => end("");
          } catch { end(""); }
        };
      } catch { ok(""); }
    });
  }
  async function restoreKey() {
    // Typhoon was removed in v0.22.0 (it keeps usage data): forget its key too.
    try { localStorage.removeItem("mia-typhoon-key"); } catch {}

    if (getKey()) return void keyCopy("readwrite", getKey());
    const k = await keyCopy("readonly");
    if (k && !getKey() && setKey(k)) diag("Groq key restored from the second copy");
  }
  const getTerms = () => { try { return (localStorage.getItem("mia-terms") || "").trim(); } catch { return ""; } };
  const TRANSCRIBER = { get ready() { return !!getKey(); }, name: "Groq" };

  const CLEAN_PROMPT = [
    "You fix a speech-to-text transcript of Thai speech mixed with English words.",
    "Correct words that were clearly misheard, using the context (Thai spelling, English terms, names, numbers).",
    "Write English terms in English letters when the speaker said an English word. Write numbers as digits (e.g. 'พระราม สี่' -> 'พระราม 4').",
    "Do not summarise, translate, add or remove content. Keep every line and its [mm:ss] time stamp at the start.",
    "Fix Thai words with the wrong tone mark or a sound-alike word, using the surrounding meaning (e.g. in a car-repair context 'อู๋' -> 'อู่'). Don't turn ordinary words into people's names.",
    "Common Thai sound-alikes to check against the meaning: ตี/ปี (e.g. student year 'ปีสาม'), ดาวน์/ดาว, โอน/โอ้, ล้าน/ลาน. Garbled English is often a known business term (e.g. 'Wealth Management'); fix it only when the meaning makes it obvious.",
    "If unsure about a word, leave it as it is. Output only the corrected lines."
  ].join("\n");
  const PART_PROMPT = [
    "You take notes from one part of a transcript of a meeting, presentation or lecture (Thai and/or English).",
    "The transcript is machine speech-to-text: ignore filler words and obvious recognition errors, infer the intended word from context.",
    "Write at most 15 short, specific bullets in the transcript's language. Start each with the topic, area or item in brackets, e.g. [Budget] or [Warehouse B / SKU 1234].",
    "Prefix bullets: DECISION:, ACTION: (task, owner, due date if said), RISK: (with impact if said), ISSUE:, or none for key points.",
    "Keep names, numbers, amounts and dates exactly as said; note who said it when clear. Mark anything unclear with [verify].",
    "End each bullet with the [mm:ss] time of the transcript line it comes from, written as (mm:ss).",
    "No introduction, no closing line."
  ].join("\n");
  // Lectures, classes, briefings, presentations: no fixed template. Like a
  // good note-taker, pick the structure that fits and lead with the facts.
  const TALK_FORMAT = [
    "Start with ONE sentence saying what this recording is and its main point (e.g. who is speaking, about what, for whom).",
    "Then a short heading that names the content (e.g. the exam, the project, the policy).",
    "If there are key numbers, dates, scores, amounts, deadlines or scope: put them first in a 2-column Markdown table (Item | Detail).",
    "Then numbered sections with headings that fit the content (## 1. ..., ## 2. ...), each with specific bullets.",
    "Organise by TOPIC (agenda item, chapter, project), not by time order. If the talk returns to an earlier topic later, put that point under the earlier topic and keep both times.",
    "If something said later corrects, updates or contradicts something earlier, keep the final version and note it, e.g. 'later clarified (mm:ss): …'.",
    "Use a Markdown table whenever items share attributes (e.g. chapter | topic | what to focus on).",
    "If the speaker gave instructions, tips, warnings or things to prepare, end with ## What to do next (bullets).",
    "If there was Q&A, add ## Q&A (question → answer).",
    "Where the input gives times, end each numbered section heading and key bullets with the source time as (mm:ss), so the reader can check the recording."
  ].join("\n");
  // Field notes: one person dictating observations over time (stock count,
  // site visit, audit walk-through). It is a living report, not a timeline:
  // a repeated point updates the earlier item and the latest info wins.
  const FIELD_PROMPT = [
    "You are an experienced internal auditor / risk officer turning one person's spoken field notes into an observation report.",
    "The input is a machine transcript of the observer dictating while on site (Thai with English terms): ignore filler and recognition errors, infer the intended meaning.",
    "This is NOT a timeline. The observer often comes back to an item to add or correct information. Merge everything said about the same area, item, location or person into ONE entry.",
    "When later information updates or contradicts earlier information, keep ONLY the latest version in the entry and add 'updated (mm:ss)'. Never list the same item twice.",
    "Structure:",
    "Start with ONE sentence: what was observed, where, when and by whom (only what was said).",
    "## Summary (3-5 bullets: the overall result and the most important findings)",
    "## Key facts (2-column Markdown table Item | Detail: counts, quantities, differences, amounts, dates, locations, people present)",
    "## Findings by area (one ### sub-heading per area/item/location/process; bullets: what was observed, what was expected if said, the gap; (mm:ss) on each bullet)",
    "## Issues & risks (Markdown table: Issue | Risk / impact | Severity High/Medium/Low (your judgement, mark [verify] if unsure))",
    "## Follow-ups (Markdown table: Action | Owner | Due date; '-' if not said)",
    "## Open questions (things still to confirm)",
    "Leave out any heading that has nothing from the recording. Keep every number, name and date exactly; write [verify] when unclear."
  ].join("\n");
  // Anything else: no template. Infer the best report for the purpose.
  const SMART_PROMPT = [
    "You are a thoughtful, skilled writer. The input is a machine transcript (Thai with English terms): ignore filler and recognition errors, infer the intended meaning.",
    "FIRST understand it: what is this recording, who is speaking, and what would a reader want to take away? Do not fill in a template.",
    "Then write what a skilled human would write for THAT purpose, choosing only the headings the content really needs (often just two or three).",
    "Start with a clear 2-4 sentence summary in good, natural prose.",
    "Use a 2-column table (Item | Detail) only when there are several concrete facts (numbers, dates, names, places, amounts).",
    "Organise by topic, not time. Merge repeated points; if something is corrected later, keep the latest version and note 'updated (mm:ss)'.",
    "Add (mm:ss) source times to key facts. Use only facts from the input; write [verify] for anything unclear."
  ].join("\n");
  // A personal story, anecdote or experience someone tells.
  const STORY_PROMPT = [
    "You are a skilled writer. The input is a machine transcript of someone telling a story or describing an experience (Thai with English terms): ignore filler and recognition errors, infer the intended meaning.",
    "Write it up the way a good journalist would retell it to a friend:",
    "- Start with a short headline-style sentence in bold.",
    "- Then 1-3 short paragraphs of natural, well-written prose: what happened, in order, with the reasons and feelings the speaker gave.",
    "- Then a '## ข้อเท็จจริงสำคัญ' (Key facts) 2-column table ONLY if there are several concrete facts (places, people, durations, amounts, dates), with (mm:ss).",
    "- Optionally a short timeline table if the story has several dated steps.",
    "Do NOT add Decisions, Action items, Risks, Next steps, advice, lessons or recommendations: this is a story, not a meeting. Nobody has to do anything.",
    "Use only what the speaker said. Mark unclear or implausible words with [?] instead of explaining them."
  ].join("\n");
  const FINAL_PROMPT = [
    "You are an experienced corporate secretary writing formal meeting minutes for the risk management team of a large Thai company.",
    "The input is notes or a machine transcript (Thai with English terms): ignore filler and recognition errors, infer the intended meaning from context.",
    "Keep the section headings below in English, exactly:",
    "## Overview  (2-3 sentences: purpose of the meeting, main outcome; attendees if mentioned)",
    "## Key points  (group by agenda topic: ### Topic, then 2-5 specific bullets each; who said what when clear)",
    "## Decisions  (bullets: the decision and, briefly, why; write - None if none)",
    "## Action items  (Markdown table with columns: Task | Owner | Due date; one row per task, start each task with a verb)",
    "## Open issues  (bullets: what is unresolved and what is needed; - None if none)",
    "## Risks raised  (bullets: risk → possible impact → mitigation if discussed; - None if none)",
    "Style: formal business language (Thai: ภาษาทางการ, concise), keep English business terms in English (e.g. KPI, audit, risk appetite).",
    "Be specific: keep names, numbers, amounts and dates. Merge duplicates. No generic filler.",
    "Organise by TOPIC (agenda item, chapter, project), not by time order. If the talk returns to an earlier topic later, put that point under the earlier topic and keep both times.",
    "If something said later corrects, updates or contradicts something earlier, keep the final version and note it, e.g. 'later clarified (mm:ss): …'.",
    "Before writing, check that every decision, action and risk in the input appears in the minutes.",
    "Where the input gives times, end key points, decisions and risks with the source time as (mm:ss), so the reader can check the recording.",
    "Use only facts from the input. If a name, number or date is unclear or missing, write [verify].",
    "Output only the Markdown. No introduction."
  ].join("\n");

  const savedOut = (() => { try { return localStorage.getItem("mia-out-lang"); } catch { return null; } })();
  const state = { jobs: [], openId: null, tab: "transcript", lang: "mix", out: savedOut === "en" ? "en" : "th", db: null };
  const $ = id => document.getElementById(id);

  // ---------- storage ----------
  function openDb() {
    return new Promise((resolve, reject) => {
      if (!("indexedDB" in window)) return reject(new Error("No storage"));
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "id" });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  function tx(mode, fn) {
    return new Promise((resolve, reject) => {
      const t = state.db.transaction(STORE, mode);
      const r = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve(r && r.result);
      const fail = () => reject(t.error || (r && r.error) || new Error("This iPhone couldn't save it (storage error)"));
      t.onerror = fail; t.onabort = fail;
    });
  }
  // iOS Safari can refuse to store a Blob that was itself read from another
  // database (it rejects with no error). Retry once with a fresh in-memory copy.
  async function saveJob(job) {
    if (job.deleted) return;   // deleted while MIA was still working on it: don't bring it back
    try { return await tx("readwrite", s => s.put(job)); }
    catch (e) {
      if (!(job.audio instanceof Blob)) throw e;
      if (!job.audioCopied) {
        try {
          job.audio = new Blob([await job.audio.arrayBuffer()], { type: job.audio.type });
          job.audioCopied = true;
          return await tx("readwrite", s => s.put(job));
        } catch {}
      }
      // Last resort: save everything except the audio (the recording itself is
      // still kept in the Record tab), so the report is never blocked.
      const { audio, ...rest } = job;
      return tx("readwrite", s => s.put({ ...rest, audioNotSaved: true }));
    }
  }
  // iOS can refuse to keep the audio inside the job (see saveJob). The same
  // recording is still in the Record tab, so fetch it from there when needed.
  async function ensureAudio(job) {
    if (job.audio instanceof Blob && job.audio.size) return job.audio;
    const blob = job.recordId && window.MIARecordAudio ? await window.MIARecordAudio(job.recordId) : null;
    if (!blob || !blob.size) throw new Error("The audio for this meeting isn't on this iPhone any more. Open it in the Record tab and tap Minutes again.");
    return blob;
  }
  const hasAudio = job => !!(job.audio || job.recordId);
  const deleteJob = id => tx("readwrite", s => s.delete(id));
  const loadJobs = () => tx("readonly", s => s.getAll());

  // ---------- helpers ----------
  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function fmtDur(sec) {
    if (!sec || !isFinite(sec)) return "";
    const m = Math.round(sec / 60);
    return m >= 60 ? Math.floor(m / 60) + " h " + (m % 60) + " min" : Math.max(1, m) + " min";
  }
  function fmtDate(ts) {
    return new Date(ts).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  }
  function statusOf(job) {
    if (job.minutes) return { label: "Minutes ready", tone: "mint", icon: "check" };
    if (job.status === "working") return { label: (job.step || "Working") + " · " + Math.round(job.progress || 0) + "%", tone: "sun", icon: "pct" };
    if (job.status === "error") return { label: job.transcriptComplete ? "No report yet" : "Needs attention", tone: "peach", icon: "alert" };
    if (job.status === "paused") return { label: "Paused · " + Math.round(job.progress || 0) + "%", tone: "lilac", icon: "pct" };
    if (job.transcript) return { label: job.status === "queued" ? "Report is next" : "Transcript ready", tone: "sky", icon: "text" };
    return { label: "Waiting to transcribe", tone: "lilac", icon: "wait" };
  }
  function audioDuration(blob) {
    return new Promise(resolve => {
      const a = document.createElement("audio");
      const url = URL.createObjectURL(blob);
      a.preload = "metadata";
      a.onloadedmetadata = () => { URL.revokeObjectURL(url); resolve(a.duration); };
      a.onerror = () => { URL.revokeObjectURL(url); resolve(0); };
      a.src = url;
      setTimeout(() => resolve(0), 4000);
    });
  }
  // ---------- Diagnostics ----------
  // A short log kept on this iPhone (no keys, no transcript text) that the
  // user can copy from Settings and send to us when something goes wrong.
  function diag(msg) {
    try {
      const log = JSON.parse(localStorage.getItem("mia-diag") || "[]");
      const ver = ((document.querySelector(".ver") || {}).textContent || "MIA") + (window.MIARelease ? " v" + window.MIARelease.number : "");
      log.push(new Date().toLocaleString() + " · " + ver + " · " + msg);
      localStorage.setItem("mia-diag", JSON.stringify(log.slice(-60)));
    } catch {}
    renderDiag();
  }
  function renderDiag() {
    const el = document.getElementById("diagLog");
    if (!el) return;
    let log = [];
    try { log = JSON.parse(localStorage.getItem("mia-diag") || "[]"); } catch {}
    el.textContent = log.length ? log.slice().reverse().join("\n") : "No problems recorded.";
  }
  function warnJob(job, msg) {
    job.warnings = [...new Set([...(job.warnings || []), msg])];
    diag(msg);
  }
  const why = (e, who) => !e ? who + " failed" :
    e.name === "AbortError" ? who + " took too long (no answer in time)" :
    e instanceof TypeError ? who + " couldn't be reached (network, or the service blocks apps in a browser): " + e.message :
    who + ": " + (e.message || e);

  function toast(msg) {
    const box = $("agentToast");
    box.textContent = msg;
    box.classList.add("show");
    clearTimeout(toast.h);
    toast.h = setTimeout(() => box.classList.remove("show"), Math.max(2200, String(msg).length * 70));
  }
  async function copyText(text, done) {
    try { await navigator.clipboard.writeText(text); toast(done); }
    catch { toast("Couldn't copy. Try again."); }
  }

  const ICON = {
    check: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    text: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M5 7h14M5 12h14M5 17h9"/></svg>',
    wait: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/></svg>',
    alert: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><path d="M12 7v6M12 17h0"/></svg>'
  };

  // ---------- list view ----------
  function renderList() {
    const list = $("agentJobs");
    const jobs = state.jobs.filter(j => !j.parentId).sort((a, b) => b.createdAt - a.createdAt);
    $("agentJobCount").textContent = jobs.length;
    if (!jobs.length) {
      list.innerHTML = '<div class="empty"><div class="empty-face" aria-hidden="true"><span class="eye"><i></i></span><span class="eye"><i></i></span></div>' +
        '<div class="empty-title">No jobs yet</div><div class="empty-hint">Add a recording above and MIA will get to work.</div></div>';
      return;
    }
    list.innerHTML = jobs.map(job => {
      const s = statusOf(job);
      const badge = s.icon === "pct" ? Math.round(job.progress || 0) + "%" : ICON[s.icon];
      const meta = [fmtDate(job.createdAt), fmtDur(job.duration), s.label].filter(Boolean).join(" · ");
      return '<button class="job" type="button" data-job="' + esc(job.id) + '">' +
        '<span class="job-badge ' + s.tone + '">' + badge + '</span>' +
        '<span class="job-text"><strong>' + esc(job.name) + '</strong><span>' + esc(meta) + '</span></span>' +
        '<svg width="9" height="15" viewBox="0 0 9 15" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m1.5 1.5 6 6-6 6"/></svg></button>';
    }).join("");
  }

  // ---------- detail view ----------
  const secOf = t => t.split(":").reduce((a, x) => a * 60 + Number(x), 0);
  // Lines the user bookmarked: the last line that starts at or before each mark.
  function markedStamps(text, marks) {
    const out = new Set();
    if (!marks || !marks.length) return out;
    const stamps = (String(text).match(/^\[(\d{1,2}:\d{2}(?::\d{2})?)\]/gm) || []).map(x => x.slice(1, -1));
    for (const mk of marks) {
      let best = null;
      for (const st of stamps) if (secOf(st) <= mk) best = st;
      if (best) out.add(best);
    }
    return out;
  }
  function renderTranscript(text, marks) {
    const lines = String(text).split(/\n+/).map(l => l.trim()).filter(Boolean);
    const hit = markedStamps(text, marks);
    return lines.map(line => {
      const m = line.match(/^\[?(\d{1,2}:\d{2}(?::\d{2})?)\]?\s*(.*)$/);
      const on = m && hit.has(m[1]);
      return m
        ? '<p class="line' + (on ? " marked" : "") + '"><span class="stamp">' + (on ? '<span class="star">★</span>' : "") + esc(m[1]) + '</span><span>' + esc(m[2]) + '</span></p>'
        : '<p class="line"><span>' + esc(line) + '</span></p>';
    }).join("");
  }

  // Minimal Markdown for minutes pasted back from Claude: headings, bullets,
  // tables and [verify] tags. Everything is escaped first.
  function renderMinutes(md) {
    const out = [];
    let table = null, list = null;
    const inline = s => esc(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, "$1<i>$2</i>").replace(/\[verify\]/gi, '<span class="verify">verify</span>')
      // (mm:ss) source times jump to that moment in the transcript.
      .replace(/\((\d{1,2}:\d{2}(?::\d{2})?)\)/g, '<button class="seek" type="button" data-seek="$1">$1</button>');
    const flush = () => {
      if (list) { out.push("<ul>" + list.join("") + "</ul>"); list = null; }
      if (table) {
        const rows = table.filter(r => !/^\s*\|?\s*:?-{2,}/.test(r));
        const cells = r => r.replace(/^\s*\||\|\s*$/g, "").split("|").map(c => c.trim());
        const head = cells(rows[0] || "");
        out.push('<div class="table-box"><table><thead><tr>' + head.map(c => "<th>" + inline(c) + "</th>").join("") + "</tr></thead><tbody>" +
          rows.slice(1).map(r => "<tr>" + cells(r).map(c => "<td>" + inline(c) + "</td>").join("") + "</tr>").join("") + "</tbody></table></div>");
        table = null;
      }
    };
    for (const raw of String(md).split("\n")) {
      const line = raw.trim();
      if (line.startsWith("|")) { if (list) flush(); (table = table || []).push(line); continue; }
      if (table) flush();
      if (/^[-*•]\s+/.test(line)) { (list = list || []).push("<li>" + inline(line.replace(/^[-*•]\s+/, "")) + "</li>"); continue; }
      if (/^\d+[.)]\s+/.test(line)) { (list = list || []).push('<li class="num"><b>' + line.match(/^\d+/)[0] + ".</b> " + inline(line.replace(/^\d+[.)]\s+/, "")) + "</li>"); continue; }
      flush();
      if (/^#{3,4}\s+/.test(line)) out.push('<h4>' + inline(line.replace(/^#+\s+/, "")) + "</h4>");
      else if (/^#{1,2}\s+/.test(line)) out.push('<h3>' + inline(line.replace(/^#+\s+/, "")) + "</h3>");
      else if (/^(-{3,}|\*{3,})$/.test(line)) continue;
      else if (line && !out.length) out.push('<p class="lead">' + inline(line) + "</p>");
      else if (line) out.push("<p>" + inline(line) + "</p>");
    }
    flush();
    return out.join("");
  }

  // Numbers, names and times in the report that the transcript doesn't have,
  // listed openly above the report so the user knows what to check.
  const checked = { minutes: null, transcript: null, found: [] };
  function reportCheck(job) {
    if (checked.minutes !== job.minutes || checked.transcript !== job.transcript) Object.assign(checked, { minutes: job.minutes, transcript: job.transcript, found: window.MIAAccuracy.checkReport(job.minutes, job.transcript) });
    return checked.found;
  }
  function checkNote(job) {
    const found = reportCheck(job);
    if (!found.length) return "";
    return '<p class="check-note"><b>Please check ' + (found.length === 1 ? "1 detail" : found.length + " details") + ".</b> Not found in the transcript: " +
      found.slice(0, 12).map(x => '<span class="verify">' + esc(x.text) + "</span>").join(" ") + (found.length > 12 ? " and " + (found.length - 12) + " more" : "") + "</p>";
  }

  function minutesStats(md) {
    const section = name => {
      const m = String(md).split(/\n(?=#{1,4}\s)/).find(s => new RegExp("^#{1,4}\\s*" + name, "i").test(s.trim()));
      if (!m) return 0;
      const rows = m.split("\n").filter(l => /^\s*[-*•]\s+/.test(l) && !isNone(clean(l.replace(/^\s*[-*•]\s+/, "")))).length;
      const trs = m.split("\n").filter(l => /^\s*\|/.test(l) && !/^\s*\|?\s*:?-{2,}/.test(l)).length;
      return rows + Math.max(0, trs - 1);
    };
    return { decisions: section("Decisions"), actions: section("Action"), risks: section("Risk") };
  }

  // ---------- Tracker: action items, decisions and risks across meetings ----------
  const clean = t => String(t || "").replace(/\*\*|__|`/g, "").replace(/\s+/g, " ").trim();
  const isNone = t => !t || /^(none|n\/a|-|ไม่มี|—)\.?$/i.test(t);
  function sectionOf(md, name) {
    return String(md || "").split(/\n(?=#{1,4}\s)/).find(x => new RegExp("^#{1,4}\\s*" + name, "i").test(x.trim())) || "";
  }
  function trackerItems() {
    const out = { actions: [], decisions: [], risks: [] };
    for (const job of state.jobs) {
      if (!job.minutes) continue;
      const done = new Set(job.doneItems || []);
      const add = (kind, i, text, extra) => { if (!isNone(text)) out[kind].push(Object.assign({ id: kind + ":" + i, job, text, done: done.has(kind + ":" + i) }, extra || {})); };
      const bullets = sec => sec.split("\n").filter(l => /^\s*[-*•]\s+/.test(l)).map(l => clean(l.replace(/^\s*[-*•]\s+/, "")));
      const act = sectionOf(job.minutes, "Action");
      const rows = act.split("\n").filter(l => /^\s*\|/.test(l) && !/^\s*\|?\s*:?-{2,}/.test(l)).slice(1);
      rows.forEach((r, i) => { const c = r.split("|").slice(1, -1).map(clean); add("actions", i, c[0], { owner: c[1] || "", due: c[2] || "" }); });
      bullets(act).forEach((t, i) => add("actions", "b" + i, t));
      bullets(sectionOf(job.minutes, "Decision")).forEach((t, i) => add("decisions", i, t));
      bullets(sectionOf(job.minutes, "Risk")).forEach((t, i) => add("risks", i, t));
    }
    for (const k in out) out[k].sort((a, b) => b.job.createdAt - a.job.createdAt);
    return out;
  }
  function renderTracker() {
    const items = trackerItems();
    $("tcActions").textContent = items.actions.filter(x => !x.done).length;
    $("tcDecisions").textContent = items.decisions.length;
    $("tcRisks").textContent = items.risks.filter(x => !x.done).length;
    $("trackerOpen").classList.toggle("hidden", !state.jobs.some(j => j.minutes));
    const on = !!state.tracker && !state.openId;
    $("agentTracker").classList.toggle("hidden", !on);
    if (!on) return;
    $("agentHome").classList.add("hidden");
    const kind = state.trackerKind || "actions";
    for (const b of $("trackerSeg").querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.kind === kind));
    $("trackerDoneWrap").classList.toggle("hidden", kind === "decisions");
    const q = $("trackerSearch").value.trim().toLowerCase();
    const showDone = $("trackerShowDone").checked;
    const list = items[kind].filter(x => (kind === "decisions" || showDone || !x.done) &&
      (!q || (x.text + " " + (x.owner || "") + " " + x.job.name).toLowerCase().includes(q)));
    $("trackerList").innerHTML = list.length ? list.map(x => {
      const meta = [x.owner && "Owner: " + x.owner, x.due && "Due: " + x.due].filter(Boolean).join(" · ");
      return '<div class="t-item' + (x.done ? " done" : "") + '">' +
        (kind === "decisions" ? "" : '<button class="t-check" type="button" data-done="' + esc(x.job.id) + "|" + esc(x.id) + '" aria-label="Mark done" aria-pressed="' + x.done + '">' + (x.done ? "✓" : "") + "</button>") +
        '<span class="t-body"><span class="t-text">' + esc(x.text) + "</span>" +
        '<span class="t-meta">' + (meta ? esc(meta) + " · " : "") + '<button type="button" data-open="' + esc(x.job.id) + '">' + esc(x.job.name) + "</button> · " + esc(fmtDate(x.job.createdAt)) + "</span></span></div>";
    }).join("") : '<div class="t-empty">' + (q ? "Nothing matches." : kind === "actions" ? "No open action items. Nice." : "Nothing here yet. It fills in as minutes are written.") + "</div>";
  }

  function renderDetail() {
    const job = state.jobs.find(j => j.id === state.openId);
    const view = $("agentDetail");
    if (!job) { view.classList.add("hidden"); $("agentHome").classList.remove("hidden"); return; }
    $("agentHome").classList.add("hidden");
    view.classList.remove("hidden");

    $("detailTitle").textContent = job.name;
    const s = statusOf(job);
    $("detailPill").textContent = s.label;
    $("detailPill").className = "detail-pill " + s.tone;
    $("detailMeta").textContent = [fmtDate(job.createdAt), fmtDur(job.duration), "Thai + English"].filter(Boolean).join(" · ");
    const done = !!job.transcript && (job.transcriptComplete || job.status === "done");
    // Say why there is no report, on both tabs: the transcript alone looks finished.
    const warns = [...(job.warnings || [])];
    if (done && !job.minutes && job.error && (job.status === "error" || job.status === "paused")) warns.unshift((job.status === "error" ? "The report isn't written yet. Tap Minutes to try again. " : "") + job.error);
    if (done && job.status === "working" && waitNote && net.ok) warns.unshift(waitNote);
    $("jobWarn").textContent = warns.map(w => "⚠ " + w).join("\n");
    $("jobWarn").classList.toggle("hidden", !warns.length);

    $("detailWorking").classList.toggle("hidden", done);
    $("detailTabs").classList.toggle("hidden", !done);
    $("detailResult").classList.toggle("hidden", !done);
    $("detailBar").classList.toggle("hidden", !done);

    if (!done) {
      const pct = Math.round(job.progress || 0);
      $("ring").style.setProperty("--p", pct);
      $("ringPct").textContent = pct + "%";
      const working = job.status === "working";
      const ready = TRANSCRIBER.ready;
      $("workTitle").textContent = working ? (job.step || "Working") + "…"
        : job.status === "error" ? "Something went wrong" : job.status === "paused" ? "Paused" : ready ? "Ready to start" : "One-time setup needed";
      $("workSub").textContent = working
        ? (!net.ok ? net.msg : waitNote || (job.stuck ? "Taking longer than usual. Check the internet, or tap Retry." : "Elapsed " + clock(Date.now() - (job.workStart || Date.now())) + " · keep MIA open on screen."))
        : job.status === "error" ? (job.error || "Try again.")
        : job.status === "paused" ? "Saved so far. Tap Continue to pick up where it stopped."
        : ready ? "Your audio is saved on this iPhone." : "Connect the free Groq service once, then MIA does the rest.";
      const go = $("workGo");
      go.classList.toggle("hidden", working && !job.stuck);
      go.textContent = working && job.stuck ? "Retry" : !ready ? "Set up Groq · free" : job.status === "paused" || (job.parts && job.parts.length) ? "Continue" : job.status === "error" ? "Try again" : "Start";
      $("workLeft").textContent = working && job.eta ? "~ " + job.eta + " min" : "–";
      $("workHeard").textContent = working && job.heard ? job.heard : "–";
      const step = job.stage === "minutes" ? 4 : (job.parts && job.parts.length) || working ? 2 : 1;
      $("workSteps").innerHTML = [
        ["Audio received", fmtDur(job.duration) || "Saved on this iPhone"],
        ["Transcribing", "Thai + English"],
        ["Transcript ready", "Search, copy or share"],
        ["Meeting minutes", "Written automatically"]
      ].map((st, i) => {
        const n = i + 1;
        const cls = n < step ? "done" : n === step ? "now" : "";
        return '<li class="' + cls + '"><span class="step-dot">' + (n < step ? ICON.check : n) + '</span><span><strong>' + st[0] + '</strong><span>' + st[1] + '</span></span></li>';
      }).join("");
      $("livePreview").classList.toggle("hidden", !job.preview);
      $("livePreviewText").textContent = job.preview || "";
      return;
    }

    const onMinutes = state.tab === "minutes";
    $("tabTranscript").setAttribute("aria-selected", String(!onMinutes));
    $("tabMinutes").setAttribute("aria-selected", String(onMinutes));
    $("tabMinutesDot").classList.toggle("hidden", !job.minutes);
    $("paneTranscript").classList.toggle("hidden", onMinutes);
    $("paneMinutes").classList.toggle("hidden", !onMinutes);

    if (!onMinutes) {
      const q = $("transcriptSearch").value.trim().toLowerCase();
      const text = q ? job.transcript.split("\n").filter(l => l.toLowerCase().includes(q)).join("\n") : job.transcript;
      $("transcriptBody").innerHTML = text.trim() ? renderTranscript(text, job.marks) : '<p class="muted">No lines match.</p>';
      $("barPrimary").innerHTML = ICON.text.replace('width="18"', 'width="18"') + "<span>Copy for summary</span>";
      $("barPrimary").dataset.act = "copySummary";
      $("barSecondary").innerHTML = "<span>Open Claude</span>";
      $("barSecondary").dataset.act = "openClaude";
    } else {
      const has = !!job.minutes;
      $("minutesEmpty").classList.toggle("hidden", has);
      const busy = job.status === "working";
      $("writeMinutes").classList.toggle("hidden", busy);
      $("writeMinutes").textContent = TRANSCRIBER.ready ? (busy ? "Writing…" : "Write minutes now") : "Set up Groq · free";
      $("minutesEmptyTitle").textContent = busy ? (!net.ok ? net.msg : waitNote || stepLine(job)) : job.status === "error" ? "The report couldn't be written" : "No minutes yet";
      $("writeMinutes").classList.toggle("hidden", busy && !job.stuck);
      if (busy && job.stuck) $("writeMinutes").textContent = "Taking long · Retry";
      $("minutesFilled").classList.toggle("hidden", !has);
      if (has) {
        const st = minutesStats(job.minutes);
        $("statDecisions").textContent = st.decisions;
        $("statActions").textContent = st.actions;
        $("statRisks").textContent = st.risks;
        $("minutesBody").innerHTML = checkNote(job) + renderMinutes(job.minutes);
        const kind = job.detectedKind || (job.kind && job.kind !== "auto" ? job.kind : "meeting");
        for (const x of $("jobKind").querySelectorAll("button")) x.setAttribute("aria-pressed", String(x.dataset.kind === kind));
        $("kindNote").textContent = (job.kind && job.kind !== "auto" ? "Set by you" : "Auto-detected") + (job.engine ? " · Heard by " + earsName(job.engine) : "");
        $("madeBy").textContent = madeBy(job);
        $("mStats").classList.toggle("hidden", kind !== "meeting");
        $("improveBtn").classList.toggle("hidden", job.source !== "live" || !hasAudio(job));
        $("improveNote").classList.toggle("hidden", job.source !== "live" || !hasAudio(job));
        const out = job.outLang || (job.lang === "en" ? "en" : "th");
        for (const x of $("jobOut").querySelectorAll("button")) x.setAttribute("aria-pressed", String(x.dataset.out === out));
      }
      $("barPrimary").innerHTML = "<span>" + (has ? "Copy minutes" : "Copy for summary") + "</span>";
      $("barPrimary").dataset.act = has ? "copyMinutes" : "copySummary";
      $("barSecondary").innerHTML = "<span>" + (has ? "Share" : "Open Claude") + "</span>";
      $("barSecondary").dataset.act = has ? "shareMinutes" : "openClaude";
    }
  }


  // ---------- engine ----------
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  class KeyError extends Error {}
  const NET_MSG = "MIA can't reach Groq right now. Check the internet, or switch network (Wi-Fi ↔ mobile data). Your recording is safe, and MIA continues by itself when it's back.";
  const BLOCKED_MSG = "Groq refused this network (403). Switch network (Wi-Fi ↔ mobile data) or turn off VPN. Your key and recording are safe, and MIA continues by itself when it's back.";

  // ---------- Is Groq reachable? ----------
  // A blocked or lost network never fails a job: everything waits here and goes
  // on by itself once Groq answers. The user sees one plain notice (#netBar).
  const net = { ok: true, msg: "", waiters: [], timer: null, fails: 0, limitTill: 0 };
  function setNet(ok, msg) {
    const was = net.ok;
    net.ok = ok; net.msg = ok ? "" : msg || NET_MSG;
    if (ok) { clearTimeout(net.timer); net.timer = null; net.waiters.splice(0).forEach(f => f()); }
    else if (!net.timer) net.timer = setTimeout(probe, 10000);
    if (was !== ok) {
      diag(ok ? "Groq can be reached again" : "Groq can't be reached (" + (msg === BLOCKED_MSG ? "403" : "network") + ")");
      if (!ok) net.lost = true;
      renderDetail();
    }
    renderNet();
  }
  const recordingNow = () => document.body.classList.contains("is-recording") || document.body.classList.contains("is-paused");
  // A light request that costs nothing: any answer except 403 means "reachable".
  async function probe() {
    clearTimeout(net.timer); net.timer = null;
    if (!getKey() || net.probing) return;
    net.probing = true;
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 8000);
    let ok = false, msg = NET_MSG;
    try { const r = await fetch(GROQ + "/models", { headers: { Authorization: "Bearer " + getKey() }, signal: ctl.signal, cache: "no-store" }); ok = r.status !== 403; if (!ok) msg = BLOCKED_MSG; }
    catch {} finally { clearTimeout(t); net.probing = false; }
    if (ok) { if (!net.ok) setNet(true); return; }
    setNet(false, msg);
  }
  const reachable = () => net.ok ? Promise.resolve() : new Promise(f => net.waiters.push(f));
  const recheck = () => { if (!net.ok && document.visibilityState === "visible") probe(); };
  window.addEventListener("online", recheck);
  document.addEventListener("visibilitychange", recheck);

  // One notice for both tabs: network first, then the free limit, then a missing key.
  function renderNet() {
    const bar = $("netBar");
    if (!bar) return;
    const limit = net.limitTill - Date.now() > 20000;
    const text = !getKey() ? (recordingNow() ? "Recording is safe. The report needs a Groq key: add it now or after Stop." : "One-time setup before your first meeting: connect Groq (free) so MIA can write the report.")
      : !net.ok ? net.msg
      : limit ? limitMsg(net.limitTill)
      : oa.why && oa.rest > Date.now() && getOpenAIKey() && (recordingNow() || running) ? oa.why + ". Using Groq's Whisper for now. Nothing is lost." : "";
    $("netText").textContent = text;
    $("netSetup").classList.toggle("hidden", !!getKey());
    bar.classList.toggle("hidden", !text);
  }
  const limitMsg = till => "Groq's free limit is used up for now. MIA continues by itself at about " + new Date(till).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }) + ". Everything so far is saved.";

  // ---------- Free limits, per model ----------
  class LimitError extends Error { constructor(till) { super(limitMsg(till)); this.till = till; } }
  class ModelError extends Error {}
  class TooLargeError extends Error {}
  class BusyError extends Error {}      // Groq has an outage: worth trying again later
  const limits = {};   // model -> time when it can be used again
  const limitedFor = m => Math.max(0, (limits[m] || 0) - Date.now());
  // "Please try again in 7m12.5s", "1h2m3s", "350ms"
  function retryMs(res, msg) {
    const h = parseFloat(res.headers.get("retry-after"));
    if (h > 0) return h * 1000;
    const m = /try again in\s+(?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?(?:([\d.]+)ms)?/i.exec(msg || "");
    const ms = m ? ((+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0)) * 1000 + (+m[4] || 0) : 0;
    return ms || (/per day|\((?:TPD|RPD|ASD)\)/i.test(msg) ? 3600000 : /per hour|\(ASH\)/i.test(msg) ? 300000 : 20000);
  }
  // shown: the time to tell the user, when this is only one step of a longer wait.
  async function waitUntil(till, shown) {
    till = Math.max(till, Date.now() + 1000); shown = Math.max(till, shown || 0);
    net.limitTill = shown; renderNet();
    if (shown === till && till - Date.now() > 20000) diag("Free limit reached, waiting " + Math.round((till - Date.now()) / 1000) + " s");
    setWaitNote(shown - Date.now() > 90000 ? limitMsg(shown) : "Free limit reached for a moment. Continuing in a few seconds…");
    // Short sleeps: timers stop while the iPhone is locked, the clock doesn't.
    while (Date.now() < till) await sleep(Math.min(2000, till - Date.now() + 50));
    net.limitTill = 0; setWaitNote(""); renderNet();
  }
  // Today's use of each text model on this iPhone (an estimate of Groq's count).
  const today = () => new Date().toISOString().slice(0, 10);
  function usage() { try { const u = JSON.parse(localStorage.getItem("mia-usage") || "{}"); if (u.day === today()) return u; } catch {} return { day: today(), m: {} }; }
  function addUse(model, tokens) { const u = usage(), x = u.m[model] = u.m[model] || { t: 0, r: 0 }; x.t += tokens || 0; x.r++; try { localStorage.setItem("mia-usage", JSON.stringify(u)); } catch {} }

  // One request to Groq. Waits out a blocked/lost network; throws LimitError
  // (free limit), ModelError (model gone), TooLargeError or KeyError.
  async function groq(path, body) {
    const isForm = body instanceof FormData;
    const model = isForm ? body.get("model") : body.model;
    let fails = 0, busy = 0;
    for (;;) {
      const key = getKey();
      if (!key) throw new KeyError("Set up Groq first.");
      if (limitedFor(model)) throw new LimitError(limits[model]);
      await reachable();
      let res, data;
      const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 120000);
      try {
        res = await fetch(GROQ + path, {
          method: "POST",
          headers: isForm ? { Authorization: "Bearer " + key } : { Authorization: "Bearer " + key, "Content-Type": "application/json" },
          body: isForm ? body : JSON.stringify(body),
          signal: ctl.signal
        });
        data = await res.json().catch(e => { if (e && e.name === "AbortError") throw e; return {}; });
      } catch {
        fails++;
        // One failure can be a blip; check at once whether Groq is reachable at all.
        if (fails === 1) await probe(); else setNet(false, NET_MSG);
        await sleep(Math.min(30000, 2000 * fails));
        continue;
      } finally { clearTimeout(timer); }
      const msg = (data.error && data.error.message) || "";
      if (res.status === 401) throw new KeyError("Groq didn't accept the saved key. Paste a new one.");
      // 403 = this network or account is refused, not a wrong key: don't ask for the key again.
      if (res.status === 403) {
        if (/model/i.test(msg)) throw new ModelError(msg);
        setNet(false, BLOCKED_MSG); continue;
      }
      if (!net.ok) setNet(true);
      if (net.lost) { net.lost = false; toast("Connected again. MIA is catching up."); }
      if (res.status === 429) {
        limits[model] = Date.now() + retryMs(res, msg) + 500;
        throw new LimitError(limits[model]);
      }
      if (res.status >= 500) {
        if (++busy > 6) throw new BusyError("Groq is having problems right now. Try again in a few minutes.");
        setWaitNote("Groq is busy. Retrying…"); await sleep(4000 * busy); setWaitNote("");
        continue;
      }
      if (res.status === 413) throw Object.assign(new TooLargeError(msg || "Too large"), { over: (() => { const m = /Limit (\d+), Requested (\d+)/i.exec(msg); return m ? m[2] - m[1] : 0; })() });
      if (!res.ok) {
        if ((res.status === 400 || res.status === 404) && /model/i.test(msg) && !/reasoning/i.test(msg)) throw new ModelError(msg);
        throw new Error(msg || "Groq error " + res.status);
      }
      addUse(model, data.usage && data.usage.total_tokens);
      return data;
    }
  }
  // A model that is gone or not allowed: forget it and use the others.
  function retire(model, e) {
    limits[model] = Date.now() + 6 * 3600 * 1000;
    for (const kind of Object.keys(MODEL_PREFS)) if (models[kind] === model && model !== MODEL_PREFS[kind].def) dropModel(kind);
    diag("Model " + model + " can't be used (" + (e.message || "").slice(0, 120) + ")");
  }

  let waitNote = "";
  function setWaitNote(t) { waitNote = t; const j = state.jobs.find(x => x.id === running); if (j) j.stepAt = Date.now(); renderDetail(); }

  function stamp(sec) {
    sec = Math.max(0, Math.floor(sec));
    const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
    return (h ? h + ":" + String(m).padStart(2, "0") : String(m).padStart(2, "0")) + ":" + String(s).padStart(2, "0");
  }

  function wav(samples, rate) {
    const buf = new ArrayBuffer(44 + samples.length * 2), v = new DataView(buf);
    const w = (o, str) => { for (let i = 0; i < str.length; i++) v.setUint8(o + i, str.charCodeAt(i)); };
    w(0, "RIFF"); v.setUint32(4, 36 + samples.length * 2, true); w(8, "WAVE"); w(12, "fmt ");
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    w(36, "data"); v.setUint32(40, samples.length * 2, true);
    for (let i = 0; i < samples.length; i++) {
      const x = Math.max(-1, Math.min(1, samples[i]));
      v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true);
    }
    return new Blob([buf], { type: "audio/wav" });
  }

  // Returns { count, part(i) -> { blob, offset } }. Decodes at 16 kHz and cuts
  // 5-minute parts. If this iPhone can't decode the file, a file under 24 MB is
  // sent whole instead.
  // Decode to 16 kHz. Some iPhones refuse a 16 kHz AudioContext for their own
  // recordings, so fall back to the normal rate and resample offline.
  async function decode16k(blob) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const buf = await blob.arrayBuffer();
    try {
      const ctx = new Ctx({ sampleRate: 16000 });
      try { return await ctx.decodeAudioData(buf.slice(0)); } finally { ctx.close && ctx.close(); }
    } catch (e1) {
      const ctx = new Ctx();
      let full;
      try { full = await new Promise((ok, bad) => { const r = ctx.decodeAudioData(buf.slice(0), ok, bad); if (r && r.catch) r.catch(bad); }); }
      finally { ctx.close && ctx.close(); }
      const Off = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      const off = new Off(1, Math.max(1, Math.ceil(full.duration * 16000)), 16000);
      const src = off.createBufferSource(); src.buffer = full; src.connect(off.destination); src.start();
      diag("Audio decoded at " + full.sampleRate + " Hz and resampled (16 kHz decode failed: " + (e1 && (e1.name || e1.message)) + ")");
      return await off.startRendering();
    }
  }
  async function splitAudio(blob) {
    try {
      const audio = await decode16k(blob);
      const rate = audio.sampleRate;
      const chans = [...Array(audio.numberOfChannels)].map((_, c) => audio.getChannelData(c));
      // Parts end in a pause, not in the middle of a word.
      const cuts = window.MIAAccuracy.quietCuts(chans[0], rate, PART_SECONDS);
      return {
        duration: audio.duration,
        count: cuts.length - 1,
        part(i) {
          const start = cuts[i], end = cuts[i + 1];
          const mono = new Float32Array(end - start);
          for (const ch of chans) for (let j = 0; j < mono.length; j++) mono[j] += ch[start + j] / chans.length;
          // Quiet recordings: lift the level so the ears hear soft speech better.
          let peak = 0; for (let j = 0; j < mono.length; j++) { const a = Math.abs(mono[j]); if (a > peak) peak = a; }
          let gain = 1;
          if (peak > 0.001 && peak < 0.5) { gain = Math.min(10, 0.9 / peak); for (let j = 0; j < mono.length; j++) mono[j] *= gain; }
          return { blob: wav(mono, rate), offset: start / rate, samples: mono, rate, gain, end: end / rate };
        }
      };
    } catch (e) {
      diag("Couldn't decode audio (" + (e && (e.name || e.message)) + "), " + (blob.type || "?") + ", " + blob.size + " bytes; sending it whole");
      if (blob.size > DIRECT_UPLOAD_MAX) throw new Error("This iPhone couldn't open this audio file. Try exporting it as m4a, or split it into shorter files.");
      return { whole: true, duration: 0, count: 1, part: () => ({ blob, offset: 0, name: "audio" }) };
    }
  }

  // File name with the right extension, so the service knows the format.
  const fileName = blob => "part." + (/wav/.test(blob.type) ? "wav" : /webm/.test(blob.type) ? "webm" : /ogg/.test(blob.type) ? "ogg" : /mpeg|mp3/.test(blob.type) ? "mp3" : "m4a");
  // ---------- OpenAI transcription (paid; the main ears once a key is saved) ----------
  // Best Thai+English accuracy. Groq's Whisper is the fallback.
  const OPENAI = "https://api.openai.com/v1";
  const OPENAI_KEY = "mia-openai-key";
  const getOpenAIKey = () => { try { return localStorage.getItem(OPENAI_KEY) || ""; } catch { return ""; } };
  const NO_CREDIT = "the account has no credit left. Add credit at platform.openai.com → Billing";
  // OpenAI has no way for an app to read the remaining credit (checked 22 Dec
  // 2026), so MIA counts down from the balance the user typed in. It is an
  // estimate: other use of the same OpenAI account isn't seen here.
  const OA_LEFT = "mia-openai-credit";      // US dollars left, by MIA's count
  const OA_FULL = "mia-openai-credit-full";  // what a full bar stands for: the balance after the last top-up
  const OA_EMPTY = "mia-openai-empty";      // "1" once OpenAI itself said: no credit
  const OA_LOW_HOURS = 3;
  const OA_REPORT_USD = 0.15;               // upper end of "3-5 THB each"
  // Official prices per minute of audio, checked 22 Dec 2026.
  const oaPerMinute = m => /mini/i.test(m) ? 0.003 : /^gpt-4o-transcribe/i.test(m) ? 0.006 : 0.0045;
  const lsGet = k => { try { return localStorage.getItem(k); } catch { return null; } };
  const lsSet = (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} };
  const creditLeft = () => { const v = parseFloat(lsGet(OA_LEFT)); return v >= 0 ? v : null; };
  const creditEmpty = () => lsGet(OA_EMPTY) === "1";
  const creditHours = () => { const v = creditLeft(); return v == null ? null : v / (oaPerMinute(useModel("openai")) * 60); };
  const hoursText = h => h >= 10 ? Math.round(h) + " hours" : h >= 1 ? (Math.floor(h * 2) / 2) + (h < 1.5 ? " hour" : " hours") : Math.floor(h * 60 / 5) * 5 + " minutes";
  function creditUsed(usd) {
    // It answers again after "no credit": topped up, by an amount MIA doesn't know.
    if (creditEmpty()) { lsSet(OA_EMPTY, null); lsSet(OA_LEFT, null); lsSet(OA_FULL, null); }
    const v = creditLeft();
    if (v != null) lsSet(OA_LEFT, String(Math.max(0, v - usd)));
    renderCredit();
  }
  function creditGone() {
    lsSet(OA_EMPTY, "1"); lsSet(OA_LEFT, "0");
    renderCredit();
  }
  // topUp: the amount was added to the balance, so the bar is full again.
  function setCredit(usd, topUp) {
    usd = Math.round(usd * 1e6) / 1e6;
    lsSet(OA_FULL, String(topUp ? usd : Math.max(5, usd, parseFloat(lsGet(OA_FULL)) || 0)));
    lsSet(OA_LEFT, String(usd)); lsSet(OA_EMPTY, null);
    oa.rest = 0; oa.why = "";   // try OpenAI again right away
    renderCredit();
  }
  // The bar on the Record screen. Always visible, and open about its limits.
  function renderCredit() {
    const bar = $("creditBar");
    if (bar) {
      const key = !!getOpenAIKey(), left = creditLeft(), h = creditHours(), gone = creditEmpty();
      const spent = h != null && h * 60 < 5;
      const level = !key ? "off" : gone || spent ? "empty" : h == null ? "unset" : h < 1 ? "empty" : h < OA_LOW_HOURS ? "low" : "ok";
      const full = Math.max(left || 0, parseFloat(lsGet(OA_FULL)) || 5);
      const pct = !key || left == null || gone || spent ? 0 : Math.max(3, Math.min(100, left / full * 100));
      bar.dataset.level = level;
      $("creditFill").style.width = pct + "%";
      $("creditTrack").classList.toggle("hidden", !key);
      $("creditTitle").textContent = !key ? "Transcribing with Groq (free)" : gone ? "OpenAI credit used up" : spent ? "OpenAI credit probably used up" : h == null ? "OpenAI credit: not set" : "OpenAI: about " + hoursText(h) + " left";
      $("creditUsd").textContent = !key ? "" : gone ? "$0" : left == null ? "" : "≈ $" + left.toFixed(2);
      $("creditSub").textContent = !key ? "Add an OpenAI key for better Thai + English accuracy."
        : gone ? "Groq's free Whisper transcribes for now, less accurately. Topped up? Tap here."
        : h == null ? "Tap to type your OpenAI balance once. MIA counts down from there."
        : (level === "ok" ? "" : "Top up before a long meeting. If it runs out, Groq takes over. ") + "An estimate: OpenAI doesn't let apps read the balance. Topped up? Tap here.";
      $("oaState").textContent = !key ? "Off" : gone ? "No credit" : h == null ? "On · credit not set" : spent ? "On · credit probably used up" : "On · about " + hoursText(h) + " left";
      $("stOa").classList.toggle("ok", key && !gone);
      $("oaCreditOpen").classList.toggle("hidden", !key);
      $("creditTop").classList.toggle("hidden", left == null);
      $("creditNow").textContent = left == null ? "Type the balance shown on OpenAI's Billing page. You only need to do this once." : "MIA's estimate now: $" + left.toFixed(2);
      $("creditExactLabel").textContent = left == null ? "OpenAI balance (US$)" : "Or type the exact balance (US$)";
    }
    renderNet();
  }
  const isNoCredit = (status, err) => status === 402 || (status === 429 || status === 403 || status === 400) && /insufficient_quota|exceeded your current quota|billing|credit/i.test([err && err.message, err && err.code, err && err.type].join(" "));
  const OA_PROMPT = "A business meeting in Thai. English business terms are kept in English, e.g. risk, KPI, audit, compliance, deadline.";
  // On unclear audio a transcriber can repeat its instructions: that isn't speech.
  const notEcho = text => { const t = text.trim(); return t.length > 20 && OA_PROMPT.includes(t) ? "" : t; };
  // seconds: length of the audio, for the credit estimate.
  async function openaiFile(blob, seconds, attempt = 0) {
    const form = new FormData();
    form.append("file", blob, fileName(blob));
    const model = useModel("openai");
    form.append("model", model);
    const terms = getTerms();
    // gpt-transcribe takes several languages and a list of terms; older models take one language.
    if (/^gpt-transcribe/i.test(model)) {
      form.append("languages[]", "th"); form.append("languages[]", "en");
      form.append("prompt", OA_PROMPT);
      for (const k of terms.split(/[,\n]+/).map(x => x.replace(/[<>]/g, "").trim()).filter(Boolean).slice(0, 40)) form.append("keywords[]", k);
    } else {
      form.append("language", "th");
      form.append("prompt", ("Thai speech with English business terms kept in English, e.g. risk, KPI, audit, compliance, deadline" + (terms ? ", " + terms : "")).slice(0, 400));
    }
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 60000);
    let res;
    try {
      res = await fetch(OPENAI + "/audio/transcriptions", { method: "POST", headers: { Authorization: "Bearer " + getOpenAIKey() }, body: form, signal: ctl.signal });
    } catch (e) {
      // One dropped request must not switch OpenAI off: try once more.
      if (attempt < 1 && e.name !== "AbortError") { await sleep(1500); return openaiFile(blob, seconds, attempt + 1); }
      throw e;
    } finally { clearTimeout(timer); }
    const data = await res.json().catch(() => ({}));
    const msg = (data.error && data.error.message) || "";
    if (!res.ok && /model/i.test(msg) && (res.status === 400 || res.status === 404) && model !== "gpt-4o-transcribe") {
      models.openai = model === MODEL_PREFS.openai.def ? "gpt-4o-transcribe" : MODEL_PREFS.openai.def;
      try { localStorage.setItem("mia-models", JSON.stringify(models)); } catch {}
      return openaiFile(blob, seconds, attempt);
    }
    if (!res.ok && isNoCredit(res.status, data.error)) { creditGone(); throw new Error(NO_CREDIT); }
    if ((res.status === 429 || res.status >= 500) && attempt < 4) { await sleep(4000 * (attempt + 1)); return openaiFile(blob, seconds, attempt + 1); }
    if (res.status === 401) throw new Error("OpenAI didn't accept the key");
    if (!res.ok) throw new Error(msg || "OpenAI " + res.status);
    creditUsed((seconds || 0) / 60 * oaPerMinute(model));
    return notEcho(data.text || "");
  }
  // Pieces of at most 30 seconds, 4 at a time: fine time stamps and fast on long
  // meetings. OpenAI's guide: splitting in the middle of a sentence loses
  // context and accuracy, so each piece ends in a pause. Silent pieces are not
  // sent: nothing to hear, and transcribers invent words for them.
  async function openaiPart(p, seconds) {
    // Not decodable on this iPhone: OpenAI reads the original m4a itself.
    if (!p.samples) { const text = await openaiFile(p.blob, seconds); return text ? "[" + stamp(p.offset) + "] " + text : ""; }
    const { quietCuts, isSilent } = window.MIAAccuracy;
    const cuts = quietCuts(p.samples, p.rate, 30), jobs = [];
    for (let k = 0; k < cuts.length - 1; k++) jobs.push({ k, s: cuts[k], e: cuts[k + 1] });
    const out = new Array(jobs.length);
    let next = 0;
    const worker = async () => {
      while (next < jobs.length) {
        const j = jobs[next++];
        const cut = p.samples.subarray(j.s, j.e);
        if (isSilent(cut, p.rate, p.gain)) { out[j.k] = ""; continue; }
        const text = await openaiFile(wav(cut, p.rate), cut.length / p.rate);
        out[j.k] = text ? "[" + stamp(p.offset + j.s / p.rate) + "] " + text : "";
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    return out.filter(Boolean).join("\n");
  }

  async function transcribePart(blob, offset, lang, name, heard) {
    const form = new FormData();
    form.append("file", blob, (name || "part") + (blob.type === "audio/wav" ? ".wav" : ".m4a"));
    form.append("response_format", "verbose_json");
    form.append("temperature", "0");
    // Meetings are Thai with English terms mixed in. Fixing the language to
    // Thai stops Whisper from guessing English (and translating), and the
    // prompt nudges it to keep English words in English spelling.
    form.append("language", "th");
    const terms = getTerms();
    form.append("prompt", ("ภาษาไทยที่มีคำภาษาอังกฤษปน เช่น risk, action item, deadline, KPI, audit, compliance" + (terms ? ", " + terms : "")).slice(0, 400));
    // Best Whisper first; when its free limit is used up, the faster Whisper.
    let data;
    for (;;) {
      const list = [...new Set([useModel("groqStt"), MODEL_PREFS.groqStt.def, useModel("groqSttAlt"), MODEL_PREFS.groqSttAlt.def])];
      const m = list.find(x => !limitedFor(x));
      if (!m) throw new LimitError(Math.min(...list.map(x => limits[x])));
      form.set("model", m);
      try { data = await groq("/audio/transcriptions", form); if (heard) heard(m); break; }
      catch (e) { if (e instanceof ModelError) retire(m, e); else if (!(e instanceof LimitError)) throw e; }
    }
    // Whisper invents text on silence and flags it itself: drop only those lines.
    const segs = (Array.isArray(data.segments) ? data.segments : []).filter(s => !(s.no_speech_prob > 0.6 && s.avg_logprob < -1));
    if (!segs.length && Array.isArray(data.segments) && data.segments.length) return "";
    if (!segs.length) return (data.text || "").trim() ? "[" + stamp(offset) + "] " + data.text.trim() : "";
    return segs.map(s => (s.text || "").trim() ? "[" + stamp(offset + (s.start || 0)) + "] " + s.text.trim() : "").filter(Boolean).join("\n");
  }

  // The report brain can be changed by the user (Compare brains). Merges and
  // notes keep the default model.
  const BRAIN_MODEL_KEY = "mia-brain";
  const reportModel = () => { try { return localStorage.getItem(BRAIN_MODEL_KEY) || useModel("groqLlm"); } catch { return useModel("groqLlm"); } };
  async function chat(system, user, maxTokens, effort, model, info) {
    model = model || useModel("groqLlm");
    const body = {
      model,
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
      temperature: 0.2,
      max_completion_tokens: maxTokens
    };
    // Only reasoning models accept this setting.
    if (/gpt-oss/i.test(model)) body.reasoning_effort = effort === "none" ? "low" : effort || "low";
    if (/qwen3/i.test(model)) { body.reasoning_effort = effort === "medium" ? "default" : "none"; body.reasoning_format = "hidden"; }
    let data;
    for (;;) {
      try { data = await groq("/chat/completions", body); break; }
      catch (e) {
        if (body.reasoning_effort && /reasoning/i.test(e.message || "") && !(e instanceof LimitError)) { delete body.reasoning_effort; delete body.reasoning_format; continue; }
        // Groq counts the room for the answer too: ask for a little less.
        const less = body.max_completion_tokens - (e.over || 1200) - 100;
        if (e instanceof TooLargeError && less >= Math.min(1500, maxTokens * 0.6)) { body.max_completion_tokens = less; continue; }
        throw e;
      }
    }
    const c = data.choices && data.choices[0] || {};
    if (info) info.cut = c.finish_reason === "length";
    return ((c.message && c.message.content) || "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  }
  // Chooses the text model for a task, so one used-up free limit never stops MIA.
  //   report: the best model; waits up to 75 s for it before using another.
  //   notes:  the best model, else the second one, else waits.
  //   polish: fixes the transcript. Optional: gives up (keeps the raw text)
  //           rather than wait, and leaves daily budget for the report.
  //   small:  quick decisions, on the second model first.
  //   notesLast: notes taken after Stop, on the second model first. On the best
  //           model they would use up its free minute, and the report would
  //           have to wait for the next one.
  const POLISH_TOKENS = 120000, POLISH_REQUESTS = 50;
  async function think(use, system, user, maxTokens, effort, used) {
    let empty = 0;
    for (;;) {
      const main = useModel("groqLlm"), alt = useModel("groqAlt");
      let list = use === "report" ? [reportModel(), main, alt, "openai/gpt-oss-20b"] : use === "small" || use === "polishLast" || use === "notesLast" ? [alt, main] : [main, alt];
      if (use === "polish" || use === "polishLast") { const x = usage().m[main]; if (x && (x.t > POLISH_TOKENS || x.r > POLISH_REQUESTS)) list = [alt]; }
      list = [...new Set(list)];
      const best = list[0], free = list.find(m => !limitedFor(m));
      let m = use === "report" && limitedFor(best) <= 75000 ? best : free || list.reduce((a, b) => limitedFor(a) <= limitedFor(b) ? a : b);
      if (limitedFor(m)) {
        if (/^polish|Live$/.test(use) && limitedFor(m) > 20000) throw new LimitError(limits[m]);
        await waitUntil(limits[m]);
      }
      const info = {};
      try {
        const out = await chat(system, user, maxTokens, empty ? "low" : effort, m, info);
        // Thinking can eat the whole answer: once more with less thinking.
        if (use === "report" && (!out || info.cut) && !empty) { empty++; diag("Report " + (out ? "cut short" : "came back empty") + " (" + m + "), trying again"); continue; }
        if (use === "report" && !out) throw new Error("The report came back empty. Tap Write minutes now to try again.");
        if (used) used(m);
        return out;
      } catch (e) {
        if (e instanceof LimitError) continue;
        if (e instanceof ModelError) { retire(m, e); if (list.some(x => limitedFor(x) < 3600000)) continue; }
        throw e;
      }
    }
  }

  // Shrinks notes until they fit one request, then writes the minutes.
  // Meeting -> minutes format; presentation or lecture -> talk summary.
  // "auto" lets the model decide and report it on the first line.
  // Applies to every report type: no invented content, length follows the audio.
  const HONEST = [
    "RULES THAT OVERRIDE THE FORMAT ABOVE:",
    "- Include a section only if the recording actually contains material for it. Leave out sections that would be empty or guessed (no 'None' sections, except formal meeting minutes).",
    "- Never invent risks, actions, owners, deadlines, KPIs, advice, coaching or next steps that nobody said. Do not judge the speaker's feelings or performance.",
    "- A 'decision' is only something people in the recording explicitly decided (e.g. 'we agreed', 'approved'). Someone describing what they did in the past is NOT a decision. An 'action' is only a task someone was asked or agreed to do.",
    "- Match the length to the recording: under 3 minutes of speech → a few sentences and at most 6 bullets; longer recordings → as long as the content needs.",
    "- If the transcript is too garbled to understand, say so in one line and summarise only what is clear.",
    "- SENSE CHECK: speech-to-text often hears a sound-alike word. Before writing a fact, ask 'is this plausible?'. If not, use the plausible reading only when it is obvious (e.g. internship 'ตีสาม-ตีสี่' is almost surely 'ปีสาม-ปีสี่' = 3rd-4th year of university), otherwise keep the words as heard and add [?].",
    "- Never explain, expand or convert an unclear word or name (no guessed clock times, amounts, company or project names). Copy it as heard and add [?]. Do not smooth contradictory or nonsensical parts into a neat story: say briefly that this part was unclear.",
    "- For a personal story or casual talk: no Decisions, Actions or Next steps sections unless the speaker clearly stated them as such."
  ].join("\n");
  function finalPrompt(job, kind) {
    const mk = (job.marks || []).map(stamp);
    const marksNote = mk.length ? "\nThe user bookmarked these moments as important while recording: " + mk.join(", ") +
      ". Make sure what was said around each time is covered, and put a ★ before those points." : "";
    const th = (job.outLang || "th") !== "en";
    const lang = marksNote + "\nWrite in " + (th ? "Thai" : "English") + ", even if the recording is in another language." +
      (th ? " ALL headings, table headers and labels must be in Thai too (e.g. ## สรุป, ## รายละเอียดสำคัญ, | รายการ | รายละเอียด |) — except formal meeting minutes, whose section headings stay in English exactly as given." : "") +
      " Write numbers as digits (e.g. พระราม 4, 3 เดือน). Fix obvious speech-to-text slips in names and places.";
    const talk = "You are an excellent note-taker. Summarise this lecture, class, briefing or presentation from the notes or machine transcript provided " +
      "(Thai with English terms; ignore filler and recognition errors, infer the intended meaning).\n" + TALK_FORMAT +
      "\nWrite headings in the output language. Keep English technical terms in English as spoken (e.g. Cost Behavior, Chapter 14)." +
      "\nBe specific and complete: keep every number, name, date and instruction. No generic filler." +
      "\nUse only facts from the input. If a name, number or date is unclear, write [verify].\nOutput only the Markdown.";
    const tail = "\nWrite headings in the output language. Keep English terms in English as spoken.\nOutput only the Markdown.";
    const field = FIELD_PROMPT + tail, smart = SMART_PROMPT + tail, story = STORY_PROMPT + tail;
    kind = kind || job.detectedKind || job.kind;
    if (kind === "meeting") return FINAL_PROMPT + "\n" + HONEST + lang;
    if (kind === "talk") return talk + "\n" + HONEST + lang;
    if (kind === "field") return field + "\n" + HONEST + lang;
    if (kind === "other") return smart + "\n" + HONEST + lang;
    if (kind === "story") return story + "\n" + HONEST + lang;
    return "First decide what was recorded:\n" +
      "- MEETING: several people discussing, deciding, assigning work.\n" +
      "- TALK: one main speaker presenting, teaching, lecturing or briefing an audience.\n" +
      "- FIELD: one person dictating their own observations or notes while on site (e.g. a stock count, store visit, inspection, audit walk-through), often coming back to earlier points.\n" +
      "- OTHER: anything else (interview, phone call, brainstorm, voice memo, ...).\n" +
      "Write the first line exactly as TYPE: meeting, TYPE: talk, TYPE: field or TYPE: other. Then follow the matching instructions.\n\n" +
      "If meeting:\n" + FINAL_PROMPT + "\n\nIf talk:\n" + talk + "\n\nIf field:\n" + field + "\n\nIf other:\n" + smart + "\n\n" + HONEST + lang;
  }
  function takeType(job, text) {
    const m = text.match(/^\s*\**\s*(?:TYPE\s*:\s*)?(meeting|talk|field|story|other)\s*\**\s*(?::\s*|\n)/i);
    if (m) { job.detectedKind = m[1].toLowerCase(); return text.slice(m[0].length).trim(); }
    if (job.kind !== "auto" && job.kind) job.detectedKind = job.kind;
    return text;
  }

  // Optional paid brain: the user's own OpenAI key writes the report in one
  // pass from the full transcript. Any failure falls back to the free brain.
  const BRAIN_KEY = "mia-openai-brain";
  const brainOn = () => { try { return localStorage.getItem(BRAIN_KEY) === "1"; } catch { return false; } };
  async function openaiChat(system, user, model) {
    model = model || useModel("openaiLlm");
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 300000);
    let res;
    try {
      res = await fetch(OPENAI + "/chat/completions", {
        method: "POST", signal: ctl.signal,
        headers: { Authorization: "Bearer " + getOpenAIKey(), "Content-Type": "application/json" },
        body: JSON.stringify({ model, messages: [{ role: "system", content: system }, { role: "user", content: user }], max_completion_tokens: 16000, reasoning_effort: "medium" })
      });
    } finally { clearTimeout(t); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = (data.error && data.error.message) || "error " + res.status;
      if (isNoCredit(res.status, data.error)) { creditGone(); throw new Error(NO_CREDIT); }
      if ((res.status === 400 || res.status === 404) && /model/i.test(msg) && model !== MODEL_PREFS.openaiLlm.def) { dropModel("openaiLlm"); return openaiChat(system, user, MODEL_PREFS.openaiLlm.def); }
      throw new Error(msg);
    }
    creditUsed(OA_REPORT_USD);
    const out = ((data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "").trim();
    if (!out) throw new Error("empty answer");
    return out;
  }

  // Auto type: decide first with a small call, then write with ONE format,
  // so formats never get mixed (e.g. a risk table on a casual voice memo).
  const CLASSIFY_PROMPT = [
    "Classify this machine transcript (Thai/English; may contain recognition errors). Answer with ONE word only:",
    "meeting = several people discussing, deciding, assigning work;",
    "talk = one main speaker teaching, lecturing, presenting or briefing an audience;",
    "field = one person dictating observations or notes on site (stock count, store visit, inspection, audit walk-through);",
    "story = one person telling a story, anecdote or personal experience, or chatting casually;",
    "other = anything else (phone call, interview, voice memo, brainstorm)."
  ].join("\n");
  async function detectKind(job) {
    if (job.kind && job.kind !== "auto") return job.kind;
    const t = job.transcript || "";
    const sample = t.length > 6000 ? t.slice(0, 3000) + "\n...\n" + t.slice(Math.floor(t.length / 2), Math.floor(t.length / 2) + 1500) + "\n...\n" + t.slice(-1500) : t;
    try {
      const out = (await think("small", CLASSIFY_PROMPT, sample, 400, "low")).toLowerCase();
      const m = out.match(/\b(meeting|talk|field|story|other)\b/);
      if (m) return m[1];
    } catch (e) { if (e instanceof BusyError) throw e; }   // no point asking for the report either
    return "";
  }

  // ---------- Compare brains ----------
  // Runs the same transcript through a few strong free models on the user's
  // Groq account and shows the reports side by side; the user picks one.
  const BRAIN_CANDIDATES = [/kimi-k2/i, /qwen3/i, /llama-4-maverick/i, /llama-3\.3-70b/i, /gpt-oss-120b/i, /gpt-oss/i];
  function brainCandidates() {
    const ids = (models.groqIds || []).filter(id => !/guard|whisper|tts|playai|compound|prompt|safety/i.test(id));
    const out = [reportModel()];
    for (const rx of BRAIN_CANDIDATES) {
      const hit = ids.filter(id => rx.test(id)).sort(newer)[0];
      if (hit && !out.includes(hit)) out.push(hit);
      if (out.length >= 4) break;
    }
    return out;
  }
  const brainName = id => id.replace(/^[^/]+\//, "").replace(/-instruct.*$/i, "");
  async function compareBrains(job) {
    if (!getKey()) return openSetup();
    if (!(job.transcript || "").trim()) return toast("There's no transcript yet.");
    if (!(models.groqIds || []).length) await refreshModels(true);
    const list = brainCandidates();
    const d = $("compareDialog");
    const res = {};
    let shown = list[0];
    const draw = () => {
      $("compareTitle").textContent = "Compare brains";
      $("compareNote").textContent = "The same recording, written by different free models on your Groq account. Tap a name to read its report, then pick the one you like.";
      $("compareTabs").innerHTML = list.map(m => '<button type="button" data-model="' + esc(m) + '" aria-pressed="' + (m === shown) + '">' + esc(brainName(m)) + (m === reportModel() ? " · current" : "") + "</button>").join("");
      const r = res[shown];
      $("compareBody").innerHTML = r == null ? '<p class="row-note">Writing with ' + esc(brainName(shown)) + "…</p>" : r.error ? '<p class="row-note">Failed: ' + esc(r.error) + "</p>" : renderMinutes(r.text);
      $("compareUse").disabled = !(r && r.text);
      $("compareUse").textContent = shown === reportModel() ? "Keep this brain" : "Use " + brainName(shown) + " from now on";
    };
    $("compareTabs").onclick = e => { const b = e.target.closest("[data-model]"); if (b) { shown = b.dataset.model; draw(); } };
    $("compareUse").onclick = async () => {
      const r = res[shown]; if (!r || !r.text) return;
      try { localStorage.setItem(BRAIN_MODEL_KEY, shown); } catch {}
      if (job.minutes && !job.minutesMia) job.minutesMia = job.minutes;
      job.minutes = r.text; job.brainModel = shown; job.pasted = false;
      await saveJob(job); d.close(); render(); renderModels();
      toast("Reports now use " + brainName(shown) + ".");
    };
    draw();
    if (!d.open) d.showModal();
    const kind = job.detectedKind || await detectKind(job);
    const text = job.transcript.length > 14000 ? job.transcript.slice(0, 14000) : job.transcript;
    for (const m of list) {
      try { res[m] = { text: takeType({ ...job }, await chat(finalPrompt(job, kind), "Transcript:\n" + text, 4000, "medium", m)) }; }
      catch (e) { res[m] = { error: e && e.message || "error" }; }
      if (d.open) draw();
    }
  }

  // Same audio, heard again by OpenAI (paid): side by side with the free ears.
  async function compareEars(job) {
    try { await ensureAudio(job); } catch (e) { return toast(e.message); }
    if (!getOpenAIKey()) return toast("Add an OpenAI key first: ⚙ Settings → Speech engines → OpenAI.");
    const min = Math.max(1, Math.round((job.duration || 0) / 60));
    if (!window.confirm("OpenAI will listen to this recording again. Cost: " + (min < 6 ? "less than 1 THB" : "about " + Math.round(min / 6) + " THB") + " (" + min + " min of audio, paid to OpenAI). Continue?")) return;
    const d = $("compareDialog");
    const res = { free: { text: job.transcript || "" }, openai: null };
    let shown = "openai";
    const body = t => '<div class="ears-text">' + esc(t).replace(/\n/g, "<br>") + "</div>";
    const draw = () => {
      $("compareTitle").textContent = "Compare ears";
      $("compareNote").textContent = "The same audio. Free = what MIA heard (" + earsName(job.engine) + "). OpenAI = heard again by OpenAI. Tap to switch and check the words you know.";
      $("compareTabs").innerHTML = [["free", "Free (now)"], ["openai", "OpenAI"]].map(([k, n]) => '<button type="button" data-model="' + k + '" aria-pressed="' + (k === shown) + '">' + n + "</button>").join("");
      const r = res[shown];
      $("compareBody").innerHTML = r == null ? '<p class="row-note">OpenAI is listening… about 1 minute per 10 minutes of audio.</p>' : r.error ? '<p class="row-note">Failed: ' + esc(r.error) + "</p>" : body(r.text);
      $("compareUse").disabled = !(res.openai && res.openai.text) || shown !== "openai";
      $("compareUse").textContent = "Use OpenAI's transcript and rewrite the report";
    };
    $("compareTabs").onclick = e => { const b = e.target.closest("[data-model]"); if (b) { shown = b.dataset.model; draw(); } };
    $("compareUse").onclick = async () => {
      if (!res.openai || !res.openai.text) return;
      job.transcriptFree = job.transcriptFree || job.transcript;
      if (job.minutes && !job.minutesMia) job.minutesMia = job.minutes;
      job.transcript = res.openai.text; job.engine = "openai"; job.heardBy = [useModel("openai")]; job.preNotes = null; job.parts = []; job.transcriptComplete = true;
      job.minutes = ""; job.status = "queued"; job.progress = 0; job.reportFrom = 80;
      await saveJob(job); d.close(); state.tab = "minutes"; render();
      processJob(job);
    };
    draw();
    if (!d.open) d.showModal();
    try {
      const sp = await splitAudio(await ensureAudio(job));
      const parts = [];
      for (let i = 0; i < sp.count; i++) parts.push(await openaiPart(sp.part(i), job.duration));
      res.openai = { text: parts.filter(Boolean).join("\n") || "(OpenAI heard nothing)" };
      diag("Compare ears: OpenAI heard " + res.openai.text.length + " characters, free " + res.free.text.length);
    } catch (e) { res.openai = { error: why(e, "OpenAI") }; }
    if (d.open) draw();
  }
  // Shown under each report: what really heard and wrote it, fallbacks included.
  const modelName = id => ({ typhoon: "Typhoon (SCB 10X)" })[id] || String(id).replace(/^[^/]+\//, "");
  function madeBy(job) {
    const kids = (job.childIds || []).map(id => state.jobs.find(j => j.id === id)).filter(Boolean);
    const ears = [...new Set([job, ...kids].flatMap(j => j.heardBy || []))];
    return [ears.length ? "Heard by " + ears.map(modelName).join(" + ") : job.engine ? "Heard by " + earsName(job.engine) : "",
      job.pasted ? "Report pasted by you" : job.brainModel ? "Written by " + modelName(job.brainModel) : ""].filter(Boolean).join(" · ");
  }
  const earsName = e => ({ openai: "OpenAI", "typhoon+whisper": "Whisper + Typhoon", whisper: "Whisper only", typhoon: "Typhoon only" })[e] || "unknown";

  async function writeMinutes(job) {
    const transcript = job.transcript || "";
    const r0 = job.reportFrom || 5;
    if (!job.kind || job.kind === "auto") setStep(job, "Checking what kind of recording", r0, r0 + (99 - r0) * 0.15, 4);
    const kind = await detectKind(job);
    setStep(job, "Writing the report", r0 + (99 - r0) * 0.15, 99, Math.min(90, 15 + transcript.length / 800));
    if (kind) job.detectedKind = kind;
    const prompt = finalPrompt(job, kind);
    const wrote = m => { job.brainModel = m; };
    if (getOpenAIKey() && brainOn() && transcript.length < 600000) {
      try { const r = takeType(job, await openaiChat(prompt, "Transcript:\n" + transcript)); job.brain = "openai"; wrote(useModel("openaiLlm")); return r; }
      catch (e) { warnJob(job, why(e, "OpenAI report") + " → used the free brain"); toast("OpenAI couldn't write the report. Using the free brain."); }
    }
    job.brain = "groq";
    if (transcript.length <= ONE_SHOT_CHARS) return takeType(job, await think("report", prompt, "Transcript:\n" + transcript, 3600, "medium", wrote));
    let notes, tail = "";
    // ~6,000-character pieces of transcript → short notes.
    const noteAll = async (text, use = "notes") => {
      const pieces = [];
      let cur = "";
      for (const l of text.split("\n")) { if (cur && (cur + l).length > 6000) { pieces.push(cur); cur = ""; } cur += l + "\n"; }
      if (cur.trim()) pieces.push(cur);
      const out = [];
      for (const p of pieces) out.push(await think(use, PART_PROMPT, "One part of the transcript:\n" + p, 800, "low"));
      return out;
    };
    if (job.preNotes && job.preNotes.length) {
      // Notes were already taken while recording; only the end is left.
      notes = [...job.preNotes]; tail = job.preTail || "";
      if (tail.length > 3500) { notes.push(...await noteAll(tail, "notesLast")); tail = ""; }
    } else if ((job.parts || []).some(p => p && p.notes)) notes = job.parts.map(p => p.notes || "").filter(Boolean);
    else notes = await noteAll(transcript);
    for (let round = 0, target = NOTES_BATCH_CHARS; ; round++) {
      // Merge until everything fits one request (at most a few rounds).
      while (notes.length > 1 && notes.join("\n\n").length + tail.length > target && round < 6) { notes = await mergeOnce(notes); round++; }
      try {
        const body = "Notes, in order:\n\n" + notes.map((n, i) => "Part " + (i + 1) + ":\n" + n).join("\n\n") + (tail.trim() ? "\n\nTranscript of the last minutes (not in the notes yet):\n" + tail : "");
        return takeType(job, await think("report", prompt, body, 3600, "medium", wrote));
      } catch (e) {
        if (!(e instanceof TooLargeError) || round >= 6) throw e;
        target = Math.round(target * 0.7);
        if (tail) { notes.push(...await noteAll(tail, "notesLast")); tail = ""; }
        else if (notes.length === 1) notes = [await think("notes", PART_PROMPT, "Shorten these notes. Keep every decision, action, risk, number and (mm:ss) time:\n\n" + notes[0], 800, "low")];
      }
    }
  }
  const MERGE_NOTES = "Merge these notes. Group them by topic (not time order): a point that returns to an earlier topic goes under that topic. Keep every decision, action, risk and key point, the (mm:ss) times, and any later corrections:\n\n";
  const mergeNotes = (list, use = "notes") => think(use, PART_PROMPT.replace("at most 15", "at most 20"), MERGE_NOTES + list.join("\n\n"), 1000, "low");
  // Neighbouring notes are merged in groups of about 6,000 characters (always at least two).
  async function mergeOnce(notes) {
    const groups = [];
    let cur = [];
    for (const n of notes) {
      if (cur.length > 1 && (cur.join("\n\n") + n).length > 6000) { groups.push(cur); cur = []; }
      cur.push(n);
    }
    if (cur.length) groups.push(cur);
    const out = [];
    for (const g of groups) out.push(g.length > 1 ? await mergeNotes(g) : g[0]);
    return out;
  }

  // The finished report and its settings, kept until a rewrite has succeeded.
  function keepBefore(job) {
    if (job.minutes) job.before = { minutes: job.minutes, outLang: job.outLang, kind: job.kind, detectedKind: job.detectedKind, pasted: job.pasted, brainModel: job.brainModel, warnings: [...(job.warnings || [])] };
  }

  let running = null;
  // Like a chat app: Record -> Stop -> the summary appears by itself.
  function showResult(job) {
    if (job.deleted) return;
    if (state.openId === job.id) {
      state.tab = "minutes";
      if (document.body.dataset.view === "agent") window.scrollTo({ top: 0, behavior: "smooth" });
    }
    toast("Minutes ready");
    if (window.MIABackup) window.MIABackup.jobDone();
  }

  // One piece of audio → best transcript: OpenAI once a key is saved. If it
  // doesn't answer, Groq's Whisper takes over (then OpenAI is tried again after
  // 5 minutes) and the user is told.
  const oa = { rest: 0, why: "" };
  async function listenPart(job, p, out, tag, mFrom, mTo) {
          const heard = m => { job.heardBy = [...new Set([...(job.heardBy || []), m])]; };
          let best = null;
          for (let round = 0; best == null && getOpenAIKey() && oa.rest < Date.now(); round++) {
            try { best = await openaiPart(p, job.duration || 120); oa.why = ""; renderNet(); }
            catch (e) {
              // Is the whole connection down? Then wait for it instead of blaming OpenAI.
              if (round < 3 && (e instanceof TypeError || e.name === "AbortError")) { await probe(); if (!net.ok) { await reachable(); continue; } }
              oa.rest = Date.now() + 5 * 60000; oa.why = why(e, "OpenAI"); renderNet();
              warnJob(job, oa.why + ". Groq's Whisper was used for some or all of this recording.");
            }
          }
          if (best != null) {
            out.raw = best; out.text = best; job.engine = "openai"; heard(useModel("openai"));
          } else {
          let raw = null;
          while (raw == null) {
            try { raw = await transcribePart(p.blob, p.offset, job.lang, p.name, heard); }
            catch (e) { if (!(e instanceof LimitError)) throw e; await waitUntil(Math.min(e.till, Date.now() + 15000), e.till); }
          }
          out.raw = raw; out.text = raw; job.engine = "whisper";
          // Second pass: fix misheard words from context.
          // Kept only if it keeps the time stamps and roughly the same length.
          if (raw.trim()) {
            try {
              if (mTo != null) setStep(job, tag + "Fixing misheard words", mFrom, mTo, 20);
              const polish = job.live && !job.live() ? "polishLast" : "polish";
              const room = Math.min(3500, 700 + Math.round(raw.length * 0.7));
              const terms = getTerms();
              const termNote = terms ? "\nNames and terms that may appear: " + terms : "";
              const fixed = await think(polish, CLEAN_PROMPT + termNote, raw, room, "none");
              const stamps = t => (t.match(/^\[\d/gm) || []).length;
              if (fixed && stamps(fixed) >= stamps(raw) * 0.8 && fixed.length > raw.length * 0.6 && fixed.length < raw.length * 1.6) out.text = fixed;
            } catch (e) { if (e instanceof KeyError) throw e; }
          }
          }
  }

  // ---------- Background transcription while recording ----------
  // The Record tab sends a small audio file about every 2 minutes. Each one is
  // saved on this iPhone first, then transcribed (same engines as below), one
  // after another, and short notes are taken along the way. At Stop only the
  // last piece and the report are left. Pieces survive a blocked network, the
  // free limit, a missing key and MIA being closed: they simply wait.
  const pre = {};
  const PIECE_TRIES = 4;
  let pieceDb = null;
  function pieces(store, mode, fn) {
    pieceDb = pieceDb || new Promise((ok, bad) => {
      const r = indexedDB.open("mia-pieces", 1);
      r.onupgradeneeded = () => { r.result.createObjectStore("pieces", { keyPath: ["rid", "idx"] }); r.result.createObjectStore("meta", { keyPath: "rid" }); };
      r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error);
    });
    return pieceDb.then(db => new Promise((ok, bad) => {
      const t = db.transaction(store, mode), q = fn(t.objectStore(store));
      t.oncomplete = () => ok(q && q.result);
      t.onerror = t.onabort = () => bad(t.error || new Error("storage error"));
    }));
  }
  const ofRid = rid => IDBKeyRange.bound([rid, 0], [rid, Infinity]);
  const savePiece = row => pieces("pieces", "readwrite", s => s.put(row)).then(() => true, e => { diag("Couldn't save a piece (" + (e && (e.name || e.message)) + ")"); return false; });
  const pieceCount = rid => pieces("pieces", "readonly", s => s.getAllKeys(ofRid(rid))).then(k => k.length ? k[k.length - 1][1] + 1 : 0, () => 0);
  function dropPieces(rid) {
    delete pre[rid];
    pieces("pieces", "readwrite", s => s.delete(ofRid(rid))).catch(() => {});
    pieces("meta", "readwrite", s => s.delete(rid)).catch(() => {});
  }
  // Leftovers that no unfinished job needs are removed after 3 days.
  async function sweepPieces() {
    try {
      const keep = new Set(state.jobs.filter(j => !j.transcriptComplete).map(j => j.preId));
      for (const m of await pieces("meta", "readonly", s => s.getAll())) if (!keep.has(m.rid) && !pre[m.rid] && Date.now() - m.at > 3 * 86400000) dropPieces(m.rid);
    } catch {}
  }
  function newP(rid) {
    const P = { rid, at: Date.now(), segs: [], notes: [], noted: 0, final: false, pumping: null };
    P.ctx = { id: "pre-" + rid, background: true, warnings: [], lang: state.lang, live: () => !P.final };
    return P;
  }
  const saveMeta = P => pieces("meta", "readwrite", s => s.put({ rid: P.rid, at: P.at, notes: P.notes, noted: P.noted, merged: P.merged || 0, engine: P.ctx.engine || "", heardBy: P.ctx.heardBy || [] })).catch(() => {});
  async function loadP(rid) {
    if (pre[rid]) return pre[rid];
    const P = newP(rid);
    try {
      const rows = await pieces("pieces", "readonly", s => s.getAll(ofRid(rid)));
      const meta = await pieces("meta", "readonly", s => s.get(rid));
      for (const r of rows) P.segs[r.idx] = { offset: r.offset, text: r.text, tries: 0 };
      if (meta) { P.at = meta.at; P.notes = meta.notes || []; P.noted = meta.noted || 0; P.merged = meta.merged || 0; P.ctx.engine = meta.engine; P.ctx.heardBy = meta.heardBy || []; }
    } catch (e) { diag(why(e, "Reading the saved pieces")); }
    return pre[rid] || (pre[rid] = P);
  }
  const preReady = () => true;
  const textOf = segs => segs.filter(x => x && x.text).map(x => x.text).join("\n");
  function preText(rid) { return pre[rid] ? textOf(pre[rid].segs) : ""; }

  async function runSeg(P, idx) {
    const S = P.segs[idx];
    try {
      let blob = S.blob;
      if (!blob) { const row = await pieces("pieces", "readonly", s => s.get([P.rid, idx])); blob = row && row.buf && new Blob([row.buf], { type: row.type }); }
      if (!blob) { S.tries = PIECE_TRIES; return; }
      const split = await splitAudio(blob);
      const texts = [];
      for (let k = 0; k < split.count; k++) {
        const p = split.part(k);
        p.offset = S.offset + (p.offset || 0);
        const out = {};
        await listenPart(P.ctx, p, out, "", null, null);
        if (out.text) texts.push(out.text);
      }
      S.text = texts.join("\n"); S.blob = null;
      saveMeta(P);
      await savePiece({ rid: P.rid, idx, offset: S.offset, text: S.text });
    } catch (e) {
      if (e instanceof KeyError) throw e;
      S.tries++;
      diag(why(e, "Background transcription of minute " + Math.round(S.offset / 60) + " (try " + S.tries + ")"));
      if (S.tries < PIECE_TRIES) await sleep(4000 * S.tries);
    }
  }
  // Notes along the way (about every 6-7 minutes of speech), so a long meeting
  // doesn't need them all after Stop.
  async function takeNotes(P) {
    if (getOpenAIKey() && brainOn()) return;
    let end = P.noted, text = "";
    while (text.length < 5000 && P.segs[end] && P.segs[end].text != null) text = textOf(P.segs.slice(P.noted, ++end));
    if (text.length < 5000) return;
    try {
      const note = await think("notesLive", PART_PROMPT, "One part of the transcript:\n" + text, 800, "low");
      if (!note) return;
      P.notes.push(note); P.noted = end;
      // Fold the oldest notes together once they no longer fit the final step.
      if (P.notes.join("\n\n").length > NOTES_BATCH_CHARS - 1500) {
        const from = P.merged || 0, group = P.notes.slice(from, from + 3);
        if (group.length === 3) { const m = await mergeNotes(group, "notesLive"); if (m) { P.notes.splice(from, 3, m); P.merged = from + 1; } }
      }
      await saveMeta(P);
    } catch (e) { if (e instanceof KeyError) throw e; diag(why(e, "Notes while recording")); }
  }
  const nextPiece = P => P.segs.findIndex(S => S && S.text == null && S.tries < PIECE_TRIES);
  function pump(P) {
    if (P.pumping) return P.pumping;
    if (!getKey()) return Promise.resolve();
    P.pumping = (async () => {
      let i;
      while ((i = nextPiece(P)) >= 0) {
        await runSeg(P, i);
        if (window.MIAPreview) window.MIAPreview(P.rid, preText(P.rid));
        if (P.onStep) P.onStep();
        if (!P.final && !P.stopped) await takeNotes(P);
      }
    })().finally(() => { P.pumping = null; });
    return P.pumping;
  }
  // partial = the piece still being recorded, saved now and then in case MIA closes.
  async function preSegment(rid, idx, blob, offset, partial, last) {
    if (!rid) return;
    let S = null;
    if (!partial) {
      const P = pre[rid] = pre[rid] || newP(rid);
      if (last) P.stopped = true;   // Stop was tapped: the rest of the notes come with the report
      if (idx === 0) saveMeta(P);
      S = P.segs[idx] = { offset, text: null, tries: 0, blob };
      pump(P).catch(e => diag(why(e, "Background transcription")));
    }
    try {
      const buf = await blob.arrayBuffer();
      if (partial && pre[rid] && pre[rid].segs[idx]) return;   // the finished piece is already in
      if (S && S.text != null) return;
      const ok = await savePiece({ rid, idx, offset, text: null, buf, type: blob.type });
      if (S && S.text != null) savePiece({ rid, idx, offset, text: S.text });
      // A long wait (blocked network): keep the audio on disk, not in memory.
      else if (S && ok && pre[rid] && pre[rid].segs.filter(x => x && x.blob).length > 3) S.blob = null;
    } catch {}
  }
  // Used by processJob: the transcript from the background pieces. Only if they
  // are mostly unusable is the whole recording transcribed again.
  async function takePre(job) {
    const P = await loadP(job.preId);
    if (!P.segs.length) return null;
    P.final = true;
    const total = Math.max(job.preCount || 0, P.segs.length);
    const step = () => {
      const left = P.segs.filter(S => S && S.text == null && S.tries < PIECE_TRIES).length;
      const from = 3 + 77 * (1 - left / total);
      setStep(job, left > 1 ? "Transcribing · " + (total - left) + " of " + total + " parts done" : "Finishing the last minutes", from, Math.min(80, from + 77 / total), 15);
    };
    P.onStep = step; step();
    for (const S of P.segs) if (S && S.text == null) S.tries = Math.min(S.tries, PIECE_TRIES - 2);
    while (nextPiece(P) >= 0) { if (!getKey()) throw new KeyError("Set up Groq first."); await pump(P); }
    P.onStep = null;
    const bad = [];
    for (let i = 0; i < total; i++) if (!P.segs[i] || P.segs[i].text == null) bad.push(i);
    if (bad.length > total / 4) { diag("Background transcript incomplete (" + (total - bad.length) + "/" + total + "), re-listening to the whole recording"); return null; }
    for (const i of bad) {
      const before = P.segs[i - 1], at = P.segs[i] ? P.segs[i].offset : before ? before.offset + 120 : 0;
      P.segs[i] = { offset: at, text: "[" + stamp(at) + "] (About 2 minutes here couldn't be transcribed. The audio is in the Record tab.)" };
      if (i < P.noted) P.noted = 0;
      warnJob(job, "About 2 minutes from " + stamp(at) + " couldn't be transcribed");
    }
    (P.ctx.warnings || []).forEach(w => warnJob(job, w));
    job.engine = P.ctx.engine; job.heardBy = P.ctx.heardBy || [];
    job.preNotes = P.noted ? P.notes : null;
    job.preTail = P.noted ? textOf(P.segs.slice(P.noted)) : "";
    return textOf(P.segs);
  }

  // ---------- Live progress ----------
  // Each step has a label, a % range and a typical duration. Between real
  // updates the % keeps creeping forward (never past the step's end), so the
  // user can see MIA is working. If a step runs far longer than usual, a
  // "Taking longer than usual" note with Retry appears.
  let ticker = null;
  function setStep(job, label, from, to, typicalSec) {
    if (job.deleted) throw new Error("The job was deleted.");   // stops the work, and any paid listening
    job.step = label; job.stepFrom = from; job.stepTo = to; job.stepSec = typicalSec || 20; job.stepAt = Date.now();
    job.progress = Math.max(job.progress || 0, from);
    if (job.background) return;
    if (!ticker) ticker = setInterval(tickProgress, 1000);
    tickProgress();
  }
  function tickProgress() {
    const job = state.jobs.find(j => j.id === running);
    if (!job || job.status !== "working") { clearInterval(ticker); ticker = null; return; }
    const t = (Date.now() - (job.stepAt || Date.now())) / 1000;
    const span = (job.stepTo || 99) - (job.stepFrom || 0);
    const p = (job.stepFrom || 0) + span * 0.95 * (1 - Math.exp(-t / (job.stepSec || 20)));
    job.progress = Math.min(99, Math.max(job.progress || 0, p));
    job.stuck = net.ok && !waitNote && t > Math.max(300, (job.stepSec || 20) * 8);
    if (state.openId === job.id) renderDetail();
    renderList();
  }
  const clock = ms => { const s = Math.max(0, Math.round(ms / 1000)); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); };
  function stepLine(job) {
    return (job.step || "Starting") + " · " + Math.round(job.progress || 0) + "% · " + clock(Date.now() - (job.workStart || Date.now()));
  }

  // ---------- One report per session ----------
  // A call or lock splits a recording into parts. Each later part is
  // transcribed as a hidden job, then joined to the first part's transcript
  // with a gap line and shifted times, and the report is rewritten once.
  const shiftLines = (text, off) => text.split("\n")
    .filter(l => !/\(Recording paused for about[^)]*\)/.test(l))
    .map(l => l.replace(/^\[((?:\d+:)?\d+:\d+)\]/, (m, t) => "[" + stamp(secOf(t) + off) + "]")).join("\n");
  function composeSeries(job) {
    if (!(job.childIds || []).length) return;
    if (job.ownDuration == null) job.ownDuration = job.duration || 0;
    if (job.ownMarks == null) job.ownMarks = job.marks || [];
    let text = job.ownTranscript || "", off = job.ownDuration, marks = [...job.ownMarks];
    let joined = 0;
    for (const id of job.childIds) {
      const c = state.jobs.find(j => j.id === id);
      if (!c || c.status !== "done" || !c.transcript) continue;
      off += c.gapSec || 0;
      const g = c.gapSec || 0, gap = g < 60 ? Math.max(1, g) + " s" : Math.round(g / 60) + " min";
      text += "\n[" + stamp(off) + "] (Recording paused for about " + gap + " because of an interruption, e.g. a phone call. Anything said during the gap is missing.)\n" + shiftLines(c.transcript, off);
      marks = marks.concat((c.marks || []).map(m => m + off));
      off += c.duration || 0;
      joined++;
    }
    if (!joined) return;
    job.transcript = text; job.duration = off; job.marks = marks;
    // Notes per 5-minute part would miss the later parts, so the minutes are
    // written from the joined transcript instead.
    job.parts = (job.parts || []).map(p => ({ ...p, notes: undefined }));
    job.preNotes = null; job.preTail = "";
  }
  async function childDone(job) {
    job.status = "done"; job.progress = 100; job.stage = "";
    await saveJob(job);
    const parent = state.jobs.find(j => j.id === job.parentId);
    if (parent && parent.transcriptComplete) {
      parent.minutes = ""; parent.status = "queued";
      await saveJob(parent);
      toast("Joined the next part. Updating the report…");
    }
  }

  async function processJob(job) {
    if (running) {
      if (job.status !== "queued") { job.status = "queued"; await saveJob(job); render(); }
      return toast("Queued: starts when the current job finishes.");
    }
    if (!getKey()) return openSetup();
    running = job.id;
    keepAwake(true);
    job.status = "working"; job.error = "";
    job.workStart = Date.now(); job.progress = 0; job.stuck = false; job.warnings = [];
    setStep(job, "Getting ready", 0, 3, 3);
    job.reportFrom = null;
    await saveJob(job); render();
    const t0 = Date.now();
    let stepsDone = 0;
    try {
      if (job.preId && !job.transcriptComplete) {
        setStep(job, "Finishing the last minutes", 3, 80, 25);
        const text = await takePre(job);
        if (text && text.trim()) {
          job.transcript = text; job.transcriptComplete = true; job.source = "pre"; job.reportFrom = 80;
          await saveJob(job);
          dropPieces(job.preId);
        }
      }
      if (job.transcriptComplete) {
        if (job.parentId) return await childDone(job);
        if (job.ownTranscript == null) job.ownTranscript = job.transcript;
        composeSeries(job);
        job.stage = "minutes"; job.reportFrom = job.reportFrom || 5; render();
        job.minutes = await writeMinutes(job); job.pasted = false;
        job.status = "done"; job.progress = 100; job.stage = "";
        await saveJob(job);
        showResult(job);
        return;
      }
      const split = await splitAudio(await ensureAudio(job));
      if (split.duration && !job.duration) job.duration = split.duration;
      const n = split.count;
      job.parts = (job.parts || []).slice(0, n);
      const long = (job.duration || n * PART_SECONDS) > ONE_SHOT_CHARS / 25;  // roughly > 4-5 min of speech
      const total = n * (long ? 2 : 1) + 1;
      const tick = () => {
        const done = job.parts.filter(p => p && p.text != null).length + (long ? job.parts.filter(p => p && p.notes != null).length : 0);
        job.progress = Math.min(99, Math.round(done / total * 100));
        const per = stepsDone ? (Date.now() - t0) / stepsDone : 40000;
        job.eta = Math.max(1, Math.round((total - done) * per / 60000));
      };
      const pr = (i, a) => Math.round((i + a) / n * 88);   // transcription = 0-88%
      for (let i = 0; i < n; i++) {
        job.parts[i] = job.parts[i] || {};
        const tag = n > 1 ? "Part " + (i + 1) + " of " + n + " · " : "";
        if (job.parts[i].text == null) {
          setStep(job, tag + (getOpenAIKey() && oa.rest < Date.now() ? "Listening (OpenAI)" : "Listening (Whisper)"), pr(i, 0), pr(i, 0.6), 30);
          const p = split.part(i);
          try { await listenPart(job, p, job.parts[i], tag, pr(i, 0.6), pr(i, long ? 0.85 : 1)); }
          catch (e) {
            if (split.whole && /valid media|could not process|decode|unsupported|corrupt|invalid file/i.test(e && e.message || "")) throw new Error("This file isn't audio that MIA can read. Choose an m4a, mp3 or wav file.");
            throw e;
          }
          stepsDone++;
          job.heard = stamp(Math.min(job.duration || Infinity, p.end || (i + 1) * PART_SECONDS));
          const lines = job.parts[i].text.split("\n");
          job.preview = lines[lines.length - 1] || job.preview;
        }
        job.transcript = job.parts.map(x => x.text || "").filter(Boolean).join("\n");
        if (long && job.parts[i].notes == null) {
          setStep(job, tag + "Taking notes", pr(i, 0.85), pr(i, 1), 12);
          job.parts[i].notes = job.parts[i].text ? await think("notes", PART_PROMPT, "Part " + (i + 1) + " of " + n + ":\n" + job.parts[i].text, 800, "low") : "";
          stepsDone++;
        }
        tick();
        job.progress = Math.max(job.progress || 0, pr(i, 1));
        await saveJob(job);
        if (state.openId === job.id) render(); else renderList();
      }
      if (!job.transcript.trim()) throw new Error("No speech was found in this recording.");
      job.transcriptComplete = true;
      if (job.preId) dropPieces(job.preId);
      job.reportFrom = 88;
      if (job.parentId) return await childDone(job);
      job.ownTranscript = job.transcript; job.ownParts = null;
      composeSeries(job);
      await saveJob(job);
      job.stage = "minutes"; render();
      job.minutes = await writeMinutes(job);
      job.status = "done"; job.progress = 100; job.stage = "";
      await saveJob(job);
      showResult(job);
    } catch (e) {
      job.status = "error"; job.stage = "";
      job.error = e && e.message ? e.message : "Something went wrong.";
      if (job.before && !job.deleted) {
        // A finished report was being rewritten: put it back instead of losing it.
        Object.assign(job, job.before, { before: null, status: "done", progress: 100, error: "" });
        warnJob(job, "Couldn't rewrite the report, so the earlier one is kept. (" + (e && e.message || "error") + ")");
        toast("Couldn't rewrite the report. The earlier one is kept.");
      } else if (e instanceof BusyError && (job.autoRuns || 0) < 3) {
        job.status = "paused";
        job.error = "Groq is having problems right now. Everything is saved, and MIA tries again by itself in about 3 minutes.";
        const again = () => running ? setTimeout(again, 30000) : autoContinue();
        setTimeout(again, 180000);
      }
      diag("Job failed: " + job.error);
      await saveJob(job);
      if (e instanceof KeyError) openSetup(job.error);
    } finally {
      running = null;
      waitNote = "";
      if (job.status === "done") job.autoRuns = 0;
      if (job.before && job.minutes) { job.before = null; saveJob(job).catch(() => {}); }
      keepAwake(false);
      render(); renderNet();
      // Start the next recording that was waiting its turn.
      const next = state.jobs.find(j => j.status === "queued" && !j.minutes);
      if (next && getKey()) setTimeout(() => processJob(next), 0);
    }
  }

  // Keep the screen on while MIA works after Stop: a locked iPhone pauses it.
  let awake = null;
  async function keepAwake(on) {
    try {
      if (!on) { const w = awake; awake = null; if (w) await w.release(); return; }
      if (!awake && navigator.wakeLock && document.visibilityState === "visible") { awake = await navigator.wakeLock.request("screen"); if (!running) keepAwake(false); }
    } catch {}
  }
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && running) { awake = null; keepAwake(true); } });

  // ---------- Groq setup sheet ----------
  function renderService() {
    const ok = !!getKey();
    $("svcState").textContent = ok ? "✓ Connected" : "Not set up";
    $("svcState").className = "";
    $("svcButton").textContent = ok ? "Change key" : "Set up";
    for (const g of document.querySelectorAll("[data-settings]")) g.classList.toggle("dot", !ok);
    $("keyRemove").classList.toggle("hidden", !ok);
    renderStatus(); renderNet();
  }
  // Settings: one plain status line per service (green = done).
  function setStatusRow(id, ok, text, need) {
    const li = $(id); if (!li) return;
    li.classList.toggle("ok", ok); li.classList.toggle("need", !ok && !!need);
    li.querySelector(".st-val").textContent = text;
  }
  function renderStatus() {
    setStatusRow("stGroq", !!getKey(), getKey() ? "✓ Connected" : "Not set up", true);
  }
  function openSetup(msg) {
    $("keyInput").value = "";
    $("keyMsg").textContent = typeof msg === "string" ? msg : getKey() ? "A key is saved on this iPhone. Paste a new one to replace it." : "No key is saved here yet. Your recordings are safe on this iPhone.";
    const d = $("groqDialog");
    if (!d.open) d.showModal();
  }
  async function saveKeyFromInput() {
    const k = $("keyInput").value.trim();
    if (!/^gsk_[A-Za-z0-9]{20,}$/.test(k)) { $("keyMsg").textContent = "That doesn't look like a Groq key. It starts with gsk_."; return; }
    $("keyMsg").textContent = "Checking…";
    // Only a clear "wrong key" answer (401) stops the save. If Groq can't be
    // reached, the key is kept so it never has to be pasted again.
    let problem = "";
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 15000);
    try {
      const r = await fetch(GROQ + "/models", { headers: { Authorization: "Bearer " + k }, signal: ctl.signal });
      if (r.status === 401) { $("keyMsg").textContent = "Groq didn't accept this key. Copy it again."; return; }
      if (r.status === 403) problem = BLOCKED_MSG;
    } catch (e) {
      problem = "Key saved. " + NET_MSG;
      diag(why(e, "Groq key check"));
    } finally { clearTimeout(timer); }
    if (!setKey(k)) {
      diag("Groq key could not be saved in this browser");
      problem = problem || "This browser didn't save the key, so MIA may ask again after you close it. Turn off Private Browsing, or open MIA from its Home Screen icon.";
    }
    $("groqDialog").close();
    if (problem.includes(NET_MSG) || problem === BLOCKED_MSG) setNet(false, problem === BLOCKED_MSG ? BLOCKED_MSG : NET_MSG); else if (!net.ok) setNet(true);
    renderService(); render();
    toast(problem || "Groq connected");
    refreshModels(true);
    for (const P of Object.values(pre)) pump(P).catch(() => {});
    const waiting = state.jobs.find(j => j.id === state.openId && !j.minutes);
    if (waiting) processJob(waiting); else autoContinue();
  }

  function render() { renderList(); renderDetail(); renderTracker(); renderService(); }

  // ---------- actions ----------
  async function addFile(file) {
    if (!file) return;
    if (!file.size) return toast("This file is empty, or the phone hasn't downloaded it yet. Open it once in Files, then choose it again.");
    const name = file.name.replace(/\.[a-z0-9]+$/i, "").slice(0, 80) || "Meeting " + fmtDate(Date.now());
    return addAudio(file, name, {});
  }

  // Live text from the phone: the minutes can be written straight away.
  function liveFields(opts) {
    const t = opts.live || "";
    // With OpenAI on, the audio is transcribed instead (more accurate); the
    // live text is kept as a fallback.
    if (getOpenAIKey()) return t ? { liveTranscript: t } : {};
    return t.replace(/\[[\d:]+\]\s*/g, "").replace(/\(Recording paused for about[^)]*\)/g, "").trim().length > 40 ? { transcript: t, transcriptComplete: true, source: "live" } : {};
  }

  // Used by the Agent tab and by the Record tab (after Stop, or "Minutes").
  async function addAudio(blob, name, opts) {
    opts = opts || {};
    if (!blob || !blob.size) return;
    if (blob.size > MAX_AUDIO_BYTES) return toast("This file is too large (over 500 MB).");
    await ready;
    if (!state.db) return toast("Storage isn't available in this browser.");
    const existing = opts.recordId && state.jobs.find(j => j.recordId === opts.recordId);
    // A later part of the same session (after a call or lock): one report.
    const parent = !existing && opts.series && state.jobs.find(j => !j.parentId && j.recordId === opts.series);
    let job = existing;
    if (!job) {
      job = {
        id: "job-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        name: name || "Meeting " + fmtDate(Date.now()), createdAt: Date.now(), lang: state.lang, outLang: state.out,
        recordId: opts.recordId || null,
        marks: opts.marks || [],
        // The Record tab already keeps this audio: no second copy (see ensureAudio).
        ...(opts.recordId ? {} : { audio: blob }), audioType: blob.type, size: blob.size,
        duration: opts.duration || await audioDuration(blob),
        status: "queued", progress: 0, transcript: "", minutes: "", parts: [], ...liveFields(opts)
      };
      if (opts.pre && opts.preCount) { job.preId = opts.pre; job.preCount = opts.preCount; }
      if (parent) {
        job.parentId = parent.id; job.gapSec = opts.gapSec || 0;
        parent.childIds = [...(parent.childIds || []), job.id];
        await saveJob(parent);
      }
      await saveJob(job);
      state.jobs.push(job);
    }
    const shown = job.parentId ? state.jobs.find(j => j.id === job.parentId) || job : job;
    if (!opts.stay) {
      state.openId = shown.id;
      state.tab = shown.minutes ? "minutes" : "transcript";
      showView("agent");
    }
    render();
    // Start (or continue) unless the minutes are done or it's already running.
    if (!job.minutes && running !== job.id) {
      if (TRANSCRIBER.ready) processJob(job);
      else if (!opts.stay) openSetup();
    }
    return job;
  }

  // Renaming a recording also renames its report.
  async function renameJob(recordId, name) {
    await ready;
    const job = state.jobs.find(j => j.recordId === recordId);
    if (!job) return;
    job.name = name;
    await saveJob(job);
    render();
  }

  // Same instructions MIA's own brain uses (type-aware: meeting, class, field,
  // other), so Claude or ChatGPT writes the report in the same format.
  function summaryText(job) {
    return (job.transcript || "").trim() ? finalPrompt(job) + "\n\nTranscript:\n" + job.transcript.trim() : MINUTES_PROMPT;
  }

  // ---------- Export: Word (.doc) and PDF (print) ----------
  function exportHtml(job) {
    const meta = [fmtDate(job.createdAt), fmtDur(job.duration)].filter(Boolean).join(" · ");
    return "<h1>" + esc(job.name) + "</h1><p>" + esc(meta) + "</p>" + renderMinutes(job.minutes) +
      "<p style=\"color:#777;font-size:9pt\">Prepared with MIA. Check items marked verify.</p>";
  }
  // Copy minutes with formatting: rich HTML (Word, Mail, Notes, Gmail) plus
  // tidy plain text (LINE, WhatsApp, plain editors). Styles are inline because
  // most editors drop <style> blocks on paste.
  function richMinutesHtml(job) {
    const S = {
      h1: "font-size:18pt;font-weight:bold;margin:0 0 4pt", h2: "font-size:14pt;font-weight:bold;margin:14pt 0 4pt;color:#8a2a1c",
      h3: "font-size:13pt;font-weight:bold;margin:12pt 0 4pt;color:#8a2a1c", p: "margin:0 0 6pt", ul: "margin:0 0 6pt;padding-left:20pt", li: "margin:0 0 2pt",
      table: "border-collapse:collapse;margin:4pt 0 8pt", th: "border:1px solid #999;padding:4pt 6pt;background:#f3e6dc;text-align:left;font-weight:bold", td: "border:1px solid #999;padding:4pt 6pt;vertical-align:top"
    };
    let h = exportHtml(job)
      .replace(/<button class="seek"[^>]*>([^<]*)<\/button>/g, "($1)")
      .replace(/<span class="verify">verify<\/span>/g, '<span style="color:#b00000">[verify]</span>')
      .replace(/<div class="table-box">|<\/div>/g, "");
    for (const tag of Object.keys(S)) h = h.replace(new RegExp("<" + tag + "(\\s[^>]*)?>", "g"), "<" + tag + ' style="' + S[tag] + '">');
    return '<div style="font-family:Calibri,\'Leelawadee UI\',Tahoma,sans-serif;font-size:11pt;color:#222">' + h + "</div>";
  }
  function plainMinutes(job) {
    const meta = [fmtDate(job.createdAt), fmtDur(job.duration)].filter(Boolean).join(" · ");
    const lines = [job.name, meta, ""];
    let rows = [];
    const cells = r => r.replace(/^\s*\||\|\s*$/g, "").split("|").map(c => c.trim());
    const flushTable = () => {
      if (!rows.length) return;
      const body = rows.filter(r => !/^\s*\|?\s*:?-{2,}/.test(r)).map(cells);
      const head = body.shift() || [];
      const numbered = /^(#|no\.?|ลำดับ|ที่)$/i.test(head[0] || "");
      body.forEach((r, i) => {
        const from = numbered ? 1 : 0;
        const rest = r.slice(from).map((c, k) => (head[k + from] && (k + from) ? head[k + from] + ": " : "") + c).filter(x => x.trim()).join(" · ");
        lines.push((numbered ? r[0] || i + 1 : i + 1) + ". " + rest);
      });
      lines.push(""); rows = [];
    };
    for (const raw of String(job.minutes || "").split("\n")) {
      if (/^\s*\|/.test(raw)) { rows.push(raw); continue; }
      flushTable();
      let l = raw.replace(/\*\*(.+?)\*\*/g, "$1").replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, "$1$2").replace(/\[verify\]/gi, "[verify]");
      const m = l.match(/^(#{1,6})\s+(.*)/);
      if (m) { if (lines[lines.length - 1] !== "") lines.push(""); lines.push(m[1].length <= 2 ? "■ " + m[2] : m[2]); continue; }
      const b = l.match(/^(\s*)[-*+]\s+(.*)/);
      if (b) { lines.push((b[1].length >= 2 ? "    ◦ " : "• ") + b[2]); continue; }
      if (/^\s*-{3,}\s*$/.test(l)) { lines.push(""); continue; }
      lines.push(l);
    }
    flushTable();
    return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  }
  function copyMinutes(job) {
    const text = plainMinutes(job);
    try {
      if (window.ClipboardItem && navigator.clipboard && navigator.clipboard.write) {
        const item = new ClipboardItem({ "text/html": new Blob([richMinutesHtml(job)], { type: "text/html" }), "text/plain": new Blob([text], { type: "text/plain" }) });
        return navigator.clipboard.write([item]).then(() => toast("Minutes copied with formatting"), () => copyText(text, "Minutes copied"));
      }
    } catch {}
    return copyText(text, "Minutes copied");
  }
  const safeName = n => (String(n || "Minutes").replace(/[\\/:*?"<>|]+/g, " ").trim() || "Minutes").slice(0, 80);
  async function exportWord(job) {
    const html = '<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word"><head><meta charset="utf-8"><title>' + esc(job.name) +
      '</title><style>body{font-family:Calibri,"Leelawadee UI",sans-serif;font-size:11pt}table{border-collapse:collapse}td,th{border:1px solid #999;padding:4px 6px}.verify{color:#b00}</style></head><body>' +
      exportHtml(job) + "</body></html>";
    const file = new File(["\ufeff" + html], safeName(job.name) + " - minutes.doc", { type: "application/msword" });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: job.name }); return; } catch (e) { if (e && e.name === "AbortError") return; }
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(file); a.download = file.name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  }
  function exportPdf(job) {
    $("printArea").innerHTML = exportHtml(job);
    const old = document.title;
    document.title = safeName(job.name) + " - minutes";
    window.print();
    setTimeout(() => { document.title = old; }, 1000);
  }

  async function act(name) {
    const job = state.jobs.find(j => j.id === state.openId);
    if (!job) return;
    if (name === "copySummary") return copyText(summaryText(job), "Copied. Open Claude and paste.");
    if (name === "openClaude") return window.open("https://claude.ai/new", "_blank", "noopener");
    if (name === "copyMinutes") return copyMinutes(job);
    if (name === "shareMinutes") {
      if (navigator.share) { try { await navigator.share({ title: job.name, text: plainMinutes(job) }); } catch {} }
      else copyMinutes(job);
    }
  }

  async function pasteMinutes() {
    const job = state.jobs.find(j => j.id === state.openId);
    let text = "";
    try { text = await navigator.clipboard.readText(); } catch {}
    if (!text) text = window.prompt("Paste the report from ChatGPT or Claude here:") || "";
    if (!text.trim()) return;
    if (job.minutes && !job.minutesMia) job.minutesMia = job.minutes;   // keep MIA's own version
    job.minutes = takeType(job, text.trim()); job.pasted = true;
    await saveJob(job);
    toast("Minutes added");
    render();
  }

  async function removeJob() {
    const job = state.jobs.find(j => j.id === state.openId);
    if (!job || !window.confirm("Delete this job? The audio, transcript and minutes will be removed from MIA.")) return;
    const gone = state.jobs.filter(j => j.id === job.id || j.parentId === job.id);
    for (const j of gone) { j.deleted = true; await deleteJob(j.id); if (j.preId) dropPieces(j.preId); }
    state.jobs = state.jobs.filter(j => j.id !== job.id && j.parentId !== job.id);
    state.openId = null;
    render();
  }

  // ---------- tabs between Record and Agent ----------
  function showView(name) {
    document.body.dataset.view = name;
    $("navRecord").setAttribute("aria-current", name === "record" ? "page" : "false");
    $("navAgent").setAttribute("aria-current", name === "agent" ? "page" : "false");
    try { localStorage.setItem("mia-view", name); } catch {}
    window.scrollTo({ top: 0 });
  }

  // Unfinished work goes on by itself when MIA is opened again (up to 3 times
  // per job, so one bad job can't loop).
  function autoContinue() {
    if (!getKey() || running) return;
    for (const j of state.jobs) if (j.status === "paused" && !j.minutes && Date.now() - j.createdAt < 3 * 86400000 && (j.autoRuns || 0) < 3) { j.status = "queued"; j.autoRuns = (j.autoRuns || 0) + 1; }
    const next = state.jobs.find(j => j.status === "queued" && !j.minutes);
    if (next) processJob(next);
  }
  let isReady;
  const ready = new Promise(ok => { isReady = ok; });

  async function init() {
    $("netSetup").addEventListener("click", () => openSetup());
    renderModels(); refreshModels();
    $("navRecord").addEventListener("click", () => showView("record"));
    $("navAgent").addEventListener("click", () => showView("agent"));
    $("agentPick").addEventListener("click", () => $("agentFile").click());
    $("agentFile").addEventListener("change", e => { addFile(e.target.files[0]); e.target.value = ""; });
    // Minutes language (Thai or English), remembered for new meetings.
    const syncLangs = () => {
      for (const x of $("agentOut").querySelectorAll("button")) x.setAttribute("aria-pressed", String(x.dataset.out === state.out));
    };
    $("agentOut").addEventListener("click", e => {
      const b = e.target.closest("button[data-out]");
      if (!b) return;
      state.out = b.dataset.out;
      try { localStorage.setItem("mia-out-lang", state.out); } catch {}
      syncLangs();
    });
    // Switch the minutes language of one meeting: rewrites only the minutes.
    $("jobOut").addEventListener("click", async e => {
      const b = e.target.closest("button[data-out]");
      const job = state.jobs.find(j => j.id === state.openId);
      if (!b || !job || job.status === "working") return;
      const cur = job.outLang || (job.lang === "en" ? "en" : "th");
      if (cur === b.dataset.out) return;
      keepBefore(job);
      job.outLang = b.dataset.out;
      job.minutes = "";
      await saveJob(job);
      render();
      if (TRANSCRIBER.ready && job.transcriptComplete) processJob(job);
    });
    syncLangs();
    // Meeting or talk: overrides auto-detection and rewrites only the summary.
    $("jobKind").addEventListener("click", async e => {
      const b = e.target.closest("button[data-kind]");
      const job = state.jobs.find(j => j.id === state.openId);
      if (!b || !job || job.status === "working") return;
      if ((job.detectedKind || job.kind) === b.dataset.kind) return;
      keepBefore(job);
      job.kind = b.dataset.kind; job.detectedKind = b.dataset.kind;
      job.minutes = "";
      await saveJob(job);
      render();
      if (TRANSCRIBER.ready && job.transcriptComplete) processJob(job);
    });
    const oaState = () => { $("oaBrain").checked = brainOn(); $("oaBrainRow").classList.toggle("hidden", !getOpenAIKey()); $("oaRemove").classList.toggle("hidden", !getOpenAIKey()); $("oaToggle").textContent = getOpenAIKey() ? "Manage" : "Add key"; renderCredit(); };
    $("oaBrain").addEventListener("change", e => {
      try { e.target.checked ? localStorage.setItem(BRAIN_KEY, "1") : localStorage.removeItem(BRAIN_KEY); } catch {}
      if (e.target.checked) refreshModels(true);
      renderModels();
      toast(e.target.checked ? "OpenAI now writes the reports (about 3-5 THB each)." : "Reports use the free brain.");
    });
    oaState();
    const oaKeyChanged = msg => {
      oa.rest = 0; oa.why = ""; lsSet(OA_EMPTY, null);
      $("oaKey").value = ""; $("oaTestNote").textContent = ""; oaState(); refreshModels(true); renderModels();
      toast(msg);
    };
    $("oaSave").addEventListener("click", () => {
      const v = $("oaKey").value.trim();
      // An empty box must never delete the saved key: that is what Remove key is for.
      if (!v) return toast(getOpenAIKey() ? "The box is empty. Your saved key is unchanged." : "Paste a key first.");
      lsSet(OPENAI_KEY, v);
      if (getOpenAIKey() !== v) return toast("This browser couldn't save the key.");
      oaKeyChanged("OpenAI on. It now transcribes new recordings (paid, about 10 THB per hour).");
    });
    $("oaRemove").addEventListener("click", () => {
      if (!window.confirm("Remove the OpenAI key from this iPhone? Groq's free Whisper will transcribe instead.")) return;
      lsSet(OPENAI_KEY, null); lsSet(OA_LEFT, null); lsSet(OA_FULL, null);
      oaKeyChanged("OpenAI off. Groq's Whisper transcribes.");
      $("oaEdit").classList.add("hidden"); $("oaToggle").setAttribute("aria-expanded", "false");
    });
    const openCredit = () => { $("creditExact").value = ""; renderCredit(); $("creditDialog").showModal(); };
    $("creditBar").addEventListener("click", () => {
      if (getOpenAIKey()) return openCredit();
      $("settingsDialog").showModal();
      $("oaEdit").classList.remove("hidden"); $("oaToggle").setAttribute("aria-expanded", "true");
    });
    $("oaCreditOpen").addEventListener("click", openCredit);
    $("creditClose").addEventListener("click", () => $("creditDialog").close());
    // Closes after one tap, so a double tap can't add the amount twice.
    $("creditAdd").addEventListener("click", e => {
      const b = e.target.closest("[data-usd]");
      if (!b || !$("creditDialog").open) return;
      setCredit((creditLeft() || 0) + Number(b.dataset.usd), true);
      $("creditDialog").close();
      toast("Added $" + b.dataset.usd + ". Balance now about $" + creditLeft().toFixed(2) + ".");
    });
    $("creditSave").addEventListener("click", () => {
      const raw = $("creditExact").value.replace(/[\s$]|USD/gi, "").replace(/^(\d+),(\d{1,2})$/, "$1.$2");
      if (!/^\d{1,4}(\.\d+)?$/.test(raw)) return toast("Type the balance in US dollars, e.g. 4.99");
      setCredit(Number(raw), false);
      $("creditDialog").close();
      toast("Balance saved.");
    });
    // Checks, from this browser, whether OpenAI answers: first the key, then
    // a 1-second silent clip (costs well under 1 satang).
    $("oaTest").addEventListener("click", async () => {
      const note = $("oaTestNote");
      if (!getOpenAIKey()) { note.textContent = "Save a key first."; return; }
      note.textContent = "Testing…";
      const step = async (what, fn) => {
        try { const r = await fn(); return r; }
        catch (e) { throw new Error(what + ": " + (e && (e.name === "TypeError" ? "blocked or no connection (" + e.message + ")" : e.message))); }
      };
      try {
        const r = await step("Key check", () => fetch(OPENAI + "/models", { headers: { Authorization: "Bearer " + getOpenAIKey() } }));
        if (r.status === 401) throw new Error("Key check: OpenAI didn't accept the key");
        if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error("Key check: HTTP " + r.status + " " + ((d.error && d.error.message) || "")); }
        try { await openaiFile(wav(new Float32Array(16000), 16000), 1); }
        catch (e) {
          if (e.message === NO_CREDIT) throw new Error("The connection and the key work, but " + NO_CREDIT + ".");
          if (e instanceof TypeError) throw new Error("This iPhone reaches OpenAI and the key works, but sending audio was blocked (" + e.message + "). MIA uses Groq's Whisper instead.");
          throw new Error("Listening test: " + e.message);
        }
        oa.rest = 0; oa.why = ""; renderNet();
        note.textContent = "✓ OpenAI answered from this iPhone. Key and listening both work.";
      } catch (e) {
        note.textContent = "✗ " + e.message;
      }
      diag("OpenAI test: " + note.textContent);
    });
    // Each "Change key" / "Set up" opens the edit box inside its own row.
    for (const [btn, box] of [["gdToggle", "gdEdit"], ["oaToggle", "oaEdit"]]) {
      $(btn).addEventListener("click", () => {
        const open = $(box).classList.toggle("hidden") === false;
        $(btn).setAttribute("aria-expanded", String(open));
      });
    }
    try { $("agentTerms").value = localStorage.getItem("mia-terms") || ""; } catch {}
    $("agentTerms").addEventListener("change", e => { try { localStorage.setItem("mia-terms", e.target.value.trim()); } catch {} });
    $("agentJobs").addEventListener("click", e => {
      const b = e.target.closest("[data-job]");
      if (!b) return;
      state.openId = b.dataset.job; state.tab = "transcript";
      $("transcriptSearch").value = "";
      render(); window.scrollTo({ top: 0 });
    });
    $("detailBack").addEventListener("click", () => { state.openId = null; render(); });
    $("improveBtn").addEventListener("click", async () => {
      const job = state.jobs.find(j => j.id === state.openId);
      if (!job || job.status === "working" || !hasAudio(job)) return;
      job.liveTranscript = job.liveTranscript || job.transcript;
      job.source = "audio"; job.status = "queued"; job.progress = 0; job.transcript = ""; job.transcriptComplete = false; job.parts = []; job.preNotes = null; job.preTail = ""; job.heardBy = []; job.engine = ""; job.minutes = "";
      state.tab = "transcript";
      await saveJob(job); render();
      processJob(job);
    });
    const openJob = () => state.jobs.find(j => j.id === state.openId && j.minutes);
    $("exportWord").addEventListener("click", () => { const j = openJob(); if (j) exportWord(j); });
    $("exportPdf").addEventListener("click", () => { const j = openJob(); if (j) exportPdf(j); });
    // Tap a (mm:ss) in the minutes: show that moment in the transcript.
    $("minutesBody").addEventListener("click", e => {
      const b = e.target.closest("[data-seek]");
      if (!b) return;
      state.tab = "transcript"; $("transcriptSearch").value = ""; renderDetail();
      const want = secOf(b.dataset.seek);
      const lines = [...$("transcriptBody").querySelectorAll(".line")];
      let best = null;
      for (const l of lines) { const st = l.querySelector(".stamp"); if (st && secOf(st.textContent.replace("★", "")) <= want) best = l; }
      if (best) { best.classList.add("seek-hit"); best.scrollIntoView({ block: "center", behavior: "smooth" }); setTimeout(() => best.classList.remove("seek-hit"), 2500); }
    });
    $("trackerOpen").addEventListener("click", () => { state.tracker = true; render(); window.scrollTo({ top: 0 }); });
    $("trackerBack").addEventListener("click", () => { state.tracker = false; render(); });
    $("trackerSeg").addEventListener("click", e => { const b = e.target.closest("button[data-kind]"); if (b) { state.trackerKind = b.dataset.kind; renderTracker(); } });
    $("trackerSearch").addEventListener("input", renderTracker);
    $("trackerShowDone").addEventListener("change", renderTracker);
    $("trackerList").addEventListener("click", async e => {
      const o = e.target.closest("[data-open]");
      if (o) { state.openId = o.dataset.open; state.tab = "minutes"; render(); window.scrollTo({ top: 0 }); return; }
      const d = e.target.closest("[data-done]");
      if (!d) return;
      const [jobId, id] = d.dataset.done.split("|");
      const job = state.jobs.find(j => j.id === jobId);
      if (!job) return;
      const set = new Set(job.doneItems || []);
      set.has(id) ? set.delete(id) : set.add(id);
      job.doneItems = [...set];
      await saveJob(job);
      renderTracker();
    });
    $("tabTranscript").addEventListener("click", () => { state.tab = "transcript"; renderDetail(); });
    $("tabMinutes").addEventListener("click", () => { state.tab = "minutes"; renderDetail(); });
    $("transcriptSearch").addEventListener("input", renderDetail);
    $("barPrimary").addEventListener("click", e => act(e.currentTarget.dataset.act));
    $("barSecondary").addEventListener("click", e => act(e.currentTarget.dataset.act));
    $("pasteMinutes").addEventListener("click", pasteMinutes);
    $("replaceMinutes").addEventListener("click", pasteMinutes);
    $("deleteJob").addEventListener("click", removeJob);
    // Retry on a stuck job reloads MIA (drops the hung request) and restarts it;
    // finished 5-minute parts are kept.
    const go = () => {
      const j = state.jobs.find(x => x.id === state.openId);
      if (!j) return;
      if (j.status === "working" && j.stuck) { diag("Retry after a stuck step: " + (j.step || "")); try { sessionStorage.setItem("mia-retry", j.id); } catch {} location.reload(); return; }
      processJob(j);
    };
    $("workGo").addEventListener("click", go);
    $("writeMinutes").addEventListener("click", go);
    $("refineClaude").addEventListener("click", () => act("copySummary"));
    $("compareEars").addEventListener("click", () => { const j = state.jobs.find(x => x.id === state.openId); if (j) compareEars(j).catch(e => toast(e.message)); });
    $("compareBtn").addEventListener("click", () => { const j = state.jobs.find(x => x.id === state.openId); if (j) compareBrains(j).catch(e => toast(e.message)); });
    $("compareClose").addEventListener("click", () => $("compareDialog").close());
    $("stGroq").addEventListener("click", () => { if (!getKey()) openSetup(); });
    renderDiag();
    $("diagCopy").addEventListener("click", () => { let t = ""; try { t = JSON.parse(localStorage.getItem("mia-diag") || "[]").join("\n"); } catch {} copyText(t || "No problems recorded.", "Copied. Paste it in the chat with Claude."); });
    $("diagClear").addEventListener("click", () => { try { localStorage.removeItem("mia-diag"); } catch {} renderDiag(); });
    // ChatGPT: copy, then the link opens the ChatGPT app (or chatgpt.com).
    $("refineGpt").addEventListener("click", () => {
      const job = state.jobs.find(j => j.id === state.openId);
      if (job) copyText(summaryText(job), "Copied. In ChatGPT, paste and send. Then come back and tap Paste.");
    });
    $("svcButton").addEventListener("click", openSetup);
    $("svcLink").addEventListener("click", openSetup);
    for (const g of document.querySelectorAll("[data-settings]")) g.addEventListener("click", () => $("settingsDialog").showModal());
    $("settingsClose").addEventListener("click", () => $("settingsDialog").close());
    $("keySave").addEventListener("click", saveKeyFromInput);
    $("keyCancel").addEventListener("click", () => $("groqDialog").close());
    $("keyRemove").addEventListener("click", () => { if (window.confirm("Remove the Groq key from this iPhone?")) { setKey(""); $("groqDialog").close(); render(); } });

    let view = "record";
    try { view = localStorage.getItem("mia-view") || "record"; } catch {}
    showView(view === "agent" ? "agent" : "record");

    await restoreKey();
    try {
      state.db = await openDb();
      state.jobs = await loadJobs();
      // A job that was running when MIA closed is paused; its finished parts are kept.
      for (const j of state.jobs) if (j.status === "working") { j.status = "paused"; j.stage = ""; saveJob(j); diag("MIA was closed or reloaded during: " + (j.step || "a job") + " (" + Math.round(j.progress || 0) + "%)"); }
      let retry = ""; try { retry = sessionStorage.getItem("mia-retry") || ""; sessionStorage.removeItem("mia-retry"); } catch {}
      const rj = retry && state.jobs.find(j => j.id === retry);
      if (rj && TRANSCRIBER.ready) { state.openId = rj.id; setTimeout(() => processJob(rj), 300); }
      else setTimeout(autoContinue, 300);
      sweepPieces();
    } catch {
      toast("Storage isn't available in this browser.");
    }
    isReady();
    render();
  }

  // Small hook for tests and screenshots.
  window.MIAAgent = { saveJob, toast, diag, preSegment, pieceCount, checkNet: () => { renderNet(); probe(); }, renderNet, audioOf: ensureAudio, preReady, openaiKey: getOpenAIKey, busy: () => !!running, state, render, renderMinutes, renderTranscript, transcriber: TRANSCRIBER, addAudio, renameJob, showView };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
