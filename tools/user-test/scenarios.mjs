// The situations MIA has to survive. Each is one person's story; `play` acts it
// out and records what they would complain about.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { sleep, URL_APP } from "./user.mjs";
import { covered, words, GROQ_KEY, OPENAI_KEY, toneWav } from "./sim.mjs";

const has = (s, re) => re.test(String(s).replace(/\s+/g, " "));

export const SCENARIOS = {
  meeting: {
    story: "A normal meeting with OpenAI: Start, star a moment, pause for coffee, Stop, read and share the report",
    async play(p) {
      p.check(await p.seen("#creditBar"), "OpenAI credit bar is on the first screen");
      await p.start(); await p.speak(10); await p.tap("#markButton"); await p.speak(10);
      p.check(has(await p.text("#liveText"), /w0\d\d\d/), "Text shows up while still recording", await p.text("#liveText"));
      await p.tap("#pauseButton");
      const t1 = await p.text("#timer"); await p.speak(5);
      p.check(await p.text("#timer") === t1, "Timer stands still during a pause");
      await p.tap("#pauseButton"); await p.speak(9);
      await p.shot("recording"); await p.stop();
      const wait = await p.report(40);
      p.check(wait < 12, "Report is ready soon after Stop", wait.toFixed(1) + " s");
      const [job] = await p.jobs(), w = words(job.transcript);
      p.check(new Set(w).size >= 25 && new Set(w).size <= 33, "Everything said outside the pause is in the transcript", new Set(w).size + " s, " + JSON.stringify([w[0], w.at(-1)]));
      p.check((job.marks || []).length === 1, "The starred moment is kept");
      p.check(await p.seen("#minutesBody"), "The report opens by itself");
      p.check(has(await p.text("#madeBy"), /gpt-transcribe/), "The report says who listened", await p.text("#madeBy"));
      await p.shot("report");
      await p.tap("#barPrimary"); await sleep(300);
      p.check(has(await p.page.evaluate(() => navigator.clipboard.readText()), /อนุมัติแผน ERM/), "Copy minutes puts the report on the clipboard");
      const [d] = await Promise.all([p.page.waitForEvent("download"), p.tap("#exportWord")]);
      p.check(fs.statSync(await d.path()).size > 1000 && /\.doc$/.test(d.suggestedFilename()), "Save as Word gives a file");
      await p.page.locator("#minutesBody .seek").first().click();
      p.check(await p.seen("#transcriptBody .line"), "Tapping a time jumps to the transcript");
      await p.tap("#detailBack"); await p.tap("#trackerOpen");
      p.check(has(await p.text("#trackerList"), /KRI/), "The tracker lists the action item");
      await p.tap("#trackerBack"); await p.tap("#navRecord");
      p.answers.push("ประชุม ERM ธันวาคม"); await p.tap("#records .record button:has-text('Rename')"); await sleep(500);
      p.check((await p.jobs())[0].name === "ประชุม ERM ธันวาคม", "Rename also renames the report");
      await p.tap("#records .record button:has-text('Play')"); await sleep(1500);
      p.check(await p.page.evaluate(() => { const a = document.querySelector("#records audio"); return a && !a.error && a.currentTime > 0; }), "The recording plays");
    }
  },
  "first-time": {
    story: "Opens MIA for the first time, records before setting anything up, mistypes the key, then gets the report",
    opts: { keys: "none" },
    async play(p) {
      p.check(has(await p.text("#netBar"), /connect Groq/i), "MIA says what to set up before the first meeting");
      await p.shot("first-open");
      await p.start(); await p.speak(12); await p.stop();
      await p.page.waitForSelector("#groqDialog[open]");
      p.check(true, "MIA asks for the key after Stop");
      await p.page.fill("#keyInput", "hello"); await p.tap("#keySave");
      p.check(has(await p.text("#keyMsg"), /doesn't look like/), "A wrong paste is explained");
      await p.page.fill("#keyInput", GROQ_KEY.replace("TEST", "WRNG")); await p.tap("#keySave"); await sleep(800);
      p.check(has(await p.text("#keyMsg"), /didn't accept/), "A rejected key is explained", await p.text("#keyMsg"));
      await p.page.fill("#keyInput", " " + GROQ_KEY + "\n"); await p.tap("#keySave");
      await p.report(60);
      p.checkWords((await p.jobs())[0].transcript, 12);
    }
  },
  "mic-denied": {
    story: "Taps Don't Allow when iPhone asks for the microphone",
    opts: { micDenied: true },
    async play(p) {
      await p.tap("#startButton"); await sleep(1500);
      p.check(has(await p.text("#warning"), /Settings/), "MIA explains how to allow the microphone", await p.text("#warning"));
      p.check(await p.seen("#startButton"), "Start can be tapped again");
    }
  },
  "double-tap": {
    story: "In a hurry, taps Start twice, and later Stop twice",
    async play(p) {
      await p.page.evaluate(() => { const b = document.getElementById("startButton"); b.click(); b.click(); });
      await p.page.waitForSelector("body.is-recording"); await p.speak(12);
      p.check(await p.page.evaluate(() => window.__mics.length) === 1, "Only one recording starts", await p.page.evaluate(() => window.__mics.length) + " microphones opened");
      await p.page.evaluate(() => { const b = document.getElementById("stopButton"); b.click(); b.click(); });
      await p.report(40); await sleep(1500);
      p.check(await p.recordings() === 1, "One recording is saved", await p.recordings());
      p.check((await p.jobs()).length === 1, "One report is made", (await p.jobs()).length);
      p.checkWords((await p.jobs())[0].transcript, 12);
      p.check(await p.page.evaluate(() => window.__mics.every(s => s.getTracks().every(t => t.readyState === "ended"))), "The microphone is off after Stop");
    }
  },
  "back-to-back": {
    story: "A second meeting starts while MIA is still writing the first report",
    async play(p) {
      p.is.reportDelay = 14000;
      await p.start(); await p.speak(10); await p.stop(); await sleep(2500);
      await p.tap("#navRecord"); await p.start(); await p.speak(16);
      p.check(await p.seen("#stopButton"), "The second recording stays on screen");
      p.check(await p.page.evaluate(() => document.body.dataset.view) === "record", "Finishing the first report doesn't move the screen");
      await p.stop(); await p.report(90, 2);
      const jobs = await p.jobs();
      p.check(jobs.length === 2, "Two meetings, two reports", jobs.length);
      p.checkWords(jobs[0].transcript, 10); p.checkWords(jobs[1].transcript, 16);
    }
  },
  "short-tap": {
    story: "Starts by mistake and stops after one second",
    async play(p) {
      await p.start(); await sleep(1000); await p.stop(); await sleep(6000);
      const s = (await p.jobs())[0];
      p.check(!s || s.status === "done" || s.error, "MIA doesn't hang", s && s.status);
      await p.tap("#navRecord"); await p.start(); await p.speak(9); await p.stop(); await p.report(40);
      p.check(true, "The next recording works");
    }
  },
  silence: {
    story: "The microphone is covered: nothing can be heard",
    opts: { silent: true },
    async play(p) {
      await p.start(); await p.speak(15);
      p.check(has(await p.text("#warning"), /only silence/), "MIA warns during the recording");
      await p.stop(); await sleep(9000);
      const [j] = await p.jobs();
      p.check(j.status === "error" && /No speech/.test(j.error), "MIA says there was no speech and doesn't invent a report", j.status + " " + j.error);
      p.check(await p.recordings() === 1, "The audio is still kept");
    }
  },
  offline: {
    story: "The Wi-Fi drops during the meeting and comes back ten seconds after Stop",
    async play(p) {
      await p.start(); await p.speak(10); await p.noInternet(true); await p.speak(16);
      p.check(has(await p.text("#netBar"), /recording is safe/i), "MIA says the recording is safe", await p.text("#netBar").catch(() => "nothing shown"));
      await p.shot("offline"); await p.stop(); await sleep(10000);
      p.check(!(await p.jobs()).some(j => j.status === "error"), "Waiting for the network isn't shown as a failure");
      await p.noInternet(false); await p.report(90);
      p.checkWords((await p.jobs())[0].transcript, 26);
    }
  },
  "airplane": {
    story: "Opens MIA with no internet at all, records, closes it, and opens it again later at home",
    async play(p) {
      await p.page.reload(); await p.settled();        // the app is stored on the phone by now
      await p.noInternet(true); await p.page.reload(); await p.settled();
      p.check(await p.seen("#startButton"), "MIA opens without internet");
      await p.start(); await p.speak(14); await p.stop(); await sleep(5000);
      await p.noInternet(false); p.is.offline = true; await p.reopen(); await sleep(1500);
      p.is.offline = false; await p.report(90);
      p.checkWords((await p.jobs())[0].transcript, 14);
    }
  },
  killed: {
    story: "iPhone closes MIA in the middle of a recording; the person opens it again",
    async play(p) {
      await p.start(); await p.speak(26); await p.reopen();
      await sleep(3000);
      p.check(await p.recordings() >= 1, "The recording is recovered", await p.recordings());
      p.check(has(await p.text("#warning"), /recover|resumed/i), "MIA explains what happened", await p.text("#warning"));
      if (await p.seen("#stopButton")) { await p.speak(9); await p.stop(); }
      await p.report(90); await sleep(4000); await p.page.waitForFunction(() => !window.MIAAgent.busy(), null, { timeout: 60000 });
      const jobs = await p.jobs(), top = jobs.filter(j => !j.parentId);
      p.check(top.length === 1, "One meeting gives one report", top.length);
      p.check(new Set(words(top[0].transcript)).size >= 23, "What was said before the crash is in the transcript", new Set(words(top[0].transcript)).size + " of 26 s");
      p.check(top[0].minutes, "The final report is there");
    }
  },
  call: {
    story: "A phone call comes in during the meeting, then the meeting goes on",
    async play(p) {
      await p.start(); await p.speak(14); await p.phoneCall(6); await p.page.waitForSelector("body.is-recording", { timeout: 15000 });
      p.check(true, "Recording continues by itself after the call");
      await p.speak(14); await p.stop(); await p.report(60); await sleep(3000);
      await p.page.waitForFunction(() => !window.MIAAgent.busy(), null, { timeout: 60000 });
      const jobs = await p.jobs(), top = jobs.filter(j => !j.parentId);
      p.check(top.length === 1, "One meeting gives one report", top.length);
      p.check(has(top[0].transcript, /Recording paused for about/), "The gap is marked in the transcript");
      p.check(words(top[0].transcript).length >= 24, "Both halves are in the transcript", words(top[0].transcript).length + " of 28 s");
      p.check(top[0].minutes, "The report is there"); await p.shot("after-call");
    }
  },
  "no-credit": {
    story: "OpenAI credit runs out in the middle of the meeting",
    async play(p) {
      await p.start(); await p.speak(11); p.is.openaiNoCredit = true; await p.speak(18);
      p.check(has(await p.text("#netBar"), /credit/i), "MIA says so during the meeting", await p.text("#netBar").catch(() => "nothing shown"));
      p.check(has(await p.text("#creditBar"), /used up/i), "The credit bar shows it's used up", await p.text("#creditBar"));
      await p.shot("no-credit"); await p.stop(); await p.report(60);
      const [j] = await p.jobs();
      p.checkWords(j.transcript, 29);
      p.check(has(await p.text("#madeBy"), /gpt-transcribe.*whisper/), "The report names both listeners", await p.text("#madeBy"));
    }
  },
  "openai-blocked": {
    story: "OpenAI doesn't accept audio from a web app",
    async play(p) {
      p.is.openaiNoCors = true;
      await p.start(); await p.speak(20); await p.stop(); await p.report(90);
      const [j] = await p.jobs(); p.checkWords(j.transcript, 20);
      p.check(has(await p.text("#jobWarn"), /Groq's Whisper/), "The report says Groq listened instead");
      p.is.openaiNoCors = false;
    }
  },
  "groq-trouble": {
    story: "Groq has an outage just when the report is due; the person tries again later",
    async play(p) {
      await p.start(); await p.speak(12); p.is.groqStatus = 503; await p.stop(); await sleep(8000);
      const t = await p.text("#agentDetail"); await p.shot("groq-busy");
      p.check(has(t, /busy|problems/i), "MIA says Groq is busy", t.replace(/\s+/g, " ").slice(0, 120));
      p.is.groqStatus = 0; await p.report(120);
      p.checkWords((await p.jobs())[0].transcript, 12);
    }
  },
  "key-revoked": {
    story: "The Groq key stops working; a new one is pasted",
    opts: { keys: "groq" },
    async play(p) {
      p.is.groqKeyBad = true; await p.start(); await p.speak(18); await p.stop();
      await p.page.waitForSelector("#groqDialog[open]", { timeout: 30000 });
      p.check(has(await p.text("#keyMsg"), /didn't accept/), "MIA explains why it asks again", await p.text("#keyMsg"));
      p.is.groqKeyBad = false; await p.page.fill("#keyInput", GROQ_KEY); await p.tap("#keySave");
      await p.report(60); p.checkWords((await p.jobs())[0].transcript, 18);
    }
  },
  "change-report": {
    story: "Switches the finished report to English, but Groq is down at that moment",
    async play(p) {
      await p.start(); await p.speak(9); await p.stop(); await p.report(40); await sleep(500);
      p.is.groqStatus = 400; await p.tap("#jobOut [data-out=en]"); await sleep(3000);
      const [j] = await p.jobs();
      p.check(j.minutes, "The finished report isn't lost when the rewrite fails", j.status + ": " + j.error);
      p.is.groqStatus = 0; await p.shot("rewrite-failed");
      p.check(has(await p.text("#jobWarn"), /earlier one is kept/), "MIA says why the report didn't change", await p.text("#jobWarn"));
      if (j.minutes) await p.tap("#jobOut [data-out=en]"); else await p.tap("#writeMinutes");
      await p.page.waitForFunction(() => /Approve the plan/.test(window.MIAAgent.state.jobs[0].minutes), null, { timeout: 30000 });
      p.check(true, "The English report arrives on the next try");
    }
  },
  "delete-running": {
    story: "Deletes a job while MIA is still working on it",
    async play(p) {
      p.is.reportDelay = 5000;
      await p.start(); await p.speak(9); await p.stop(); await sleep(2500);
      await p.tap("#deleteJob"); await sleep(8000);
      p.check((await p.jobs()).length === 0, "It is gone"); await p.reopen();
      p.check((await p.jobs()).length === 0, "It stays gone after reopening MIA", (await p.jobs()).length + " came back");
      p.is.reportDelay = 500; await p.tap("#navRecord"); await p.start(); await p.speak(9); await p.stop(); await p.report(40);
      p.check(true, "The next meeting works");
    }
  },
  "audio-file": {
    story: "Picks a 6-minute m4a and an mp3 from Files, and once a PDF by mistake",
    async play(p, { tmp }) {
      const src = toneWav(path.join(tmp, "talk.wav"), 400), m4a = path.join(p.dir, "ประชุม บอร์ด <Q4>.m4a"), mp3 = path.join(p.dir, "short.mp3"), pdf = path.join(p.dir, "slides.m4a");
      execFileSync("ffmpeg", ["-v", "error", "-y", "-i", src, "-t", "360", "-c:a", "aac", "-b:a", "96k", m4a]);
      execFileSync("ffmpeg", ["-v", "error", "-y", "-i", src, "-t", "30", "-b:a", "96k", mp3]);
      fs.writeFileSync(pdf, "%PDF-1.7 not audio".repeat(200));
      await p.tap("#navAgent"); await p.page.setInputFiles("#agentFile", m4a); await p.report(90);
      p.checkWords((await p.jobs())[0].transcript, 360, { slack: 5 });
      p.check(has(await p.text("#detailTitle"), /<Q4>/), "The file name is shown as it is");
      await p.tap("#detailBack"); await p.page.setInputFiles("#agentFile", mp3); await p.report(60, 2);
      p.checkWords((await p.jobs())[1].transcript, 30);
      await p.tap("#detailBack"); await p.page.setInputFiles("#agentFile", pdf); await sleep(6000);
      const bad = (await p.jobs())[2];
      p.check(bad.status === "error", "A file that isn't audio ends with a message, not a wait", bad.status);
      await p.shot("bad-file");
      p.check(/isn't audio/.test(bad.error), "The message is about the file", bad.error);
    }
  },
  "free-limit": {
    story: "Groq's free limit is reached during the meeting (no OpenAI key)",
    opts: { keys: "groq", piece: 4 },
    async play(p) {
      await p.start(); await p.speak(70);
      await p.stop(); const w = await p.report(200);
      p.checkWords((await p.jobs())[0].transcript, 70, { slack: 4 });
      p.notes.push("      waited " + w.toFixed(0) + " s after Stop");
    }
  },
  quiet: {
    story: "Uses Quiet screen so nobody sees the recorder",
    async play(p) {
      await p.tap(".view-record [data-settings]"); await p.tap("#quietToggle [data-quiet='1']"); await p.tap("#settingsClose");
      await p.start(); await sleep(600);
      p.check(await p.seen(".quiet"), "The dark cover appears");
      await p.tap(".quiet"); p.check(await p.seen("#stopButton"), "One tap shows Stop again");
      await p.speak(9); await p.stop(); await p.report(40); p.check(!(await p.seen(".quiet")), "The cover is gone after Stop");
      await p.reopen(); p.check((await p.jobs())[0].minutes, "The report is still there after reopening");
    }
  },
  "openai-setup": {
    story: "Adds an OpenAI key, tests it, and types the balance",
    opts: { keys: "groq" },
    async play(p) {
      await p.tap("#creditBar"); await p.page.fill("#oaKey", OPENAI_KEY); await p.tap("#oaSave"); await sleep(500);
      if (!await p.seen("#oaTest")) await p.tap("#oaToggle");
      await p.tap("#oaTest"); await sleep(2500);
      p.check(has(await p.text("#oaTestNote"), /both work/), "Test OpenAI gives a clear answer", await p.text("#oaTestNote"));
      await p.tap("#settingsClose"); await p.tap("#creditBar"); await p.page.fill("#creditExact", "4,99"); await p.tap("#creditSave"); await sleep(300);
      p.check(has(await p.text("#creditBar"), /18 hours/), "The bar shows the hours left", await p.text("#creditBar"));
      await p.tap("#creditBar"); await p.tap("#creditAdd [data-usd='5']"); await sleep(300);
      p.check(has(await p.text("#creditBar"), /9\.99/), "A top-up is added", await p.text("#creditBar"));
    }
  },
  screens: {
    story: "Looks through every screen on a small iPhone SE",
    opts: { device: "iPhone SE" },
    async play(p) {
      const look = async name => {
        await p.shot(name);
        const r = await p.page.evaluate(() => {
          const w = screen.width, root = document.querySelector("dialog[open]") || document.body, wide = [], small = [], cut = [];
          for (const e of root.querySelectorAll("button, a, input, h1, h2, h3, p, small, strong, b, span")) {
            const b = e.getBoundingClientRect(); if (!b.width || !b.height || e.closest(".hidden, .sr-only, [aria-hidden=true], .table-box, .drop-face, .toast")) continue;
            if (e.matches(".seek, .t-meta button")) continue;   // links inside a line of text; their touch area is larger
            if (b.right > w + 1 || b.left < -1) wide.push((e.id || e.className || e.tagName) + ": " + e.textContent.trim().slice(0, 30));
            if (e.tagName === "BUTTON" && [...e.children].some(c => c.getBoundingClientRect().right > b.right + 1)) cut.push(e.textContent.trim().slice(0, 30));
            if (e.tagName === "BUTTON" && b.height < 28) small.push((e.id || e.className) + " " + Math.round(b.height) + "px");
          }
          return { scroll: document.documentElement.scrollWidth - w, wide, small, cut };
        });
        p.check(r.scroll <= 1 && !r.wide.length, name + ": nothing sticks out of the screen", r.scroll + "px; " + r.wide.slice(0, 3).join(" | "));
        p.check(!r.cut.length, name + ": button texts fit", r.cut.join(", "));
        p.check(!r.small.length, name + ": buttons are big enough to tap", r.small.join(", "));
      };
      await look("record"); await p.tap(".view-record [data-settings]"); await look("settings"); await p.tap("#oaToggle"); await look("settings-openai"); await p.tap("#settingsClose");
      await p.tap("#creditBar"); await look("credit"); await p.tap("#creditClose");
      await p.tap(".view-record .ver"); await look("whats-new"); await p.tap("#releaseClose");
      await p.start(); await sleep(1500); await look("recording"); await p.speak(8); await p.stop(); await sleep(600); await look("working"); await p.report(40); await sleep(600);
      await look("report"); await p.tap("#tabTranscript"); await look("transcript"); await p.tap("#detailBack"); await look("agent"); await p.tap("#trackerOpen"); await look("tracker");
    }
  },
  "close-early": {
    story: "Taps Stop and closes MIA at once, then opens it again later",
    async play(p) {
      p.is.reportDelay = 6000;
      await p.start(); await p.speak(18); await p.stop(); await sleep(1500); await p.reopen();
      p.is.reportDelay = 800; await p.report(60);
      p.checkWords((await p.jobs())[0].transcript, 18);
      p.check((await p.jobs()).length === 1 && await p.recordings() === 1, "One recording, one report");
    }
  },
  "english-class": {
    story: "Records a class, wants the report in English, and changes the type to Meeting",
    async play(p) {
      p.is.kind = "talk";
      await p.tap(".view-record [data-settings]"); await p.tap("#agentOut [data-out=en]"); await p.page.fill("#agentTerms", "ERM, KRI"); await p.tap("#settingsClose");
      await p.start(); await p.speak(9); await p.stop(); await p.report(40);
      p.check(/risk committee/.test((await p.jobs())[0].minutes), "The report is in English");
      p.check(await p.page.locator('#jobKind [data-kind=talk][aria-pressed=true]').count() === 1, "MIA recognises a class");
      p.is.report = "## Overview\nHello <img src=x onerror=\"window.__hacked=1\"> **bold**\n| A | B |\n|---|\n| only one cell |";
      await p.tap("#jobKind [data-kind=meeting]"); await sleep(3000);
      p.check(has(await p.text("#minutesBody"), /<img src=x/) && !await p.page.evaluate(() => window.__hacked), "Odd characters in a report are shown as text and break nothing");
    }
  },
  "storage-full": {
    story: "The phone's storage fills up during the meeting",
    async play(p) {
      await p.start(); await p.speak(9);
      await p.page.evaluate(() => {       // from now on nothing bigger than text can be stored
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (v, ...k) {
          const r = put.call(this, v, ...k);
          if (Object.values(v || {}).some(x => (x && (x.size || x.byteLength)) > 2000)) this.transaction.abort();
          return r;
        };
      });
      await p.speak(12);
      p.check(has(await p.text("#warning"), /storage/i), "MIA warns during the recording", await p.text("#warning"));
      await p.shot("storage-full"); await p.stop(); await sleep(6000);
      const [j] = await p.jobs();
      p.check(j && new Set(words(j.transcript)).size >= 18, "The transcript is still made", j ? new Set(words(j.transcript)).size + " of 21 s, " + j.status + " " + j.error : "no job");
      p.check(j && j.minutes, "The report is still made");
      await p.reopen(); await sleep(1500);
      p.check(await p.recordings() === 1 && (await p.jobs())[0].minutes, "After reopening, the audio saved before it was full is back, and the report too", await p.recordings() + " recordings");
    }
  },
  outage: {
    story: "Groq is out for two minutes when the report is due; nobody touches the phone",
    long: true,
    async play(p) {
      await p.start(); await p.speak(9); p.is.groqStatus = 503; await p.stop(); await sleep(120000);
      p.check(has(await p.text("#jobWarn"), /tries again by itself/), "MIA says it will try again", await p.text("#jobWarn")); await p.shot("outage");
      p.is.groqStatus = 0; await p.report(240); p.check(true, "The report arrives without a tap");
    }
  },
  "long-talk": {
    story: "Stop after a long meeting: the last minutes and the report mustn't queue behind each other",
    async play(p) {
      p.is.dense = 13;       // each 8-second piece holds about as much text as 2 minutes of talk
      await p.start(); await p.speak(34); await p.tap("#pauseButton"); await sleep(62000); await p.tap("#pauseButton");
      await p.speak(6); await p.stop();
      const wait = await p.report(200), [j] = await p.jobs();
      p.check(wait < 25, "Report is ready soon after Stop", wait.toFixed(0) + " s");
      p.check(new Set(words(j.transcript)).size >= 37 && new Set(covered(j.minutes)).size >= 37, "The report is based on everything", new Set(covered(j.minutes)).size + " s");
      p.notes.push("      Groq after Stop: " + p.services.log.filter(l => l.at > p.stoppedAt - 60000 && /chat/.test(l.url)).map(l => ((l.at - p.stoppedAt) / 1000).toFixed(0) + "s " + l.code + " " + (l.model || "") + " " + (l.tokens || "")).join(", "));
      p.notes.push("      waited " + wait.toFixed(0) + " s; " + j.transcript.length + " characters; written by " + j.brainModel);
    }
  },
  update: {
    story: "MIA updates itself from the previous version; recordings, reports and keys stay",
    async play(p, { web, tmp }) {
      if (p.opts.live) return p.notes.push("skipped on the published site");
      const old = path.join(tmp, "old-web"); fs.rmSync(old, { recursive: true, force: true }); fs.cpSync(web, old, { recursive: true });
      const sw = path.join(old, "sw.js"); fs.writeFileSync(sw, fs.readFileSync(sw, "utf8").replace(/mia-pwa-v[\d.]+/, "mia-pwa-v0.0.1"));
      const next = p.site.dir; p.site.dir = old;
      // Start over as a phone that only ever saw the older version.
      await p.page.evaluate(async () => { for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister(); for (const k of await caches.keys()) await caches.delete(k); });
      await p.page.goto(URL_APP); await p.settled(); await sleep(1500);
      p.check((await p.page.evaluate(() => caches.keys())).join() === "mia-pwa-v0.0.1", "The older version is installed");
      await p.start(); await p.speak(9); await p.stop(); await p.report(40);
      p.site.dir = next; await p.tap("#navRecord"); await p.start(); await p.page.evaluate(() => window.MIACheckUpdate()); await p.speak(9);
      p.check(await p.seen("#stopButton"), "An update never interrupts a recording");
      await p.stop(); await p.report(40, 2); await p.reopen(); await sleep(2000);
      const keys = (await p.page.evaluate(() => caches.keys())).join();
      p.check(keys !== "mia-pwa-v0.0.1" && !/,/.test(keys), "The new version is in use after reopening", keys);
      p.check((await p.jobs()).filter(j => j.minutes).length === 2 && await p.recordings() === 2, "Recordings and reports are still there");
      p.check(await p.page.evaluate(() => !!localStorage.getItem("mia-groq-key")), "The key is still there");
    }
  },
  hour: {
    story: "A real 60-minute meeting with OpenAI",
    long: true, opts: { long: true, piece: 0 },
    async play(p) { await hour(p, 60); }
  },
  "hour-free": {
    story: "A real 60-minute meeting on Groq only, with its free limits",
    long: true, opts: { long: true, piece: 0, keys: "groq" },
    async play(p) { await hour(p, 60); }
  }
};

async function hour(p, min) {
  await p.start(); await p.speak(min * 60 / 2); await p.shot("half-way");
  p.notes.push("      half-way notice: " + (await p.seen("#netBar") ? await p.text("#netBar") : "none"));
  await p.speak(min * 60 / 2); await p.stop();
  const wait = await p.report(1800), [j] = await p.jobs();
  p.check(wait < 60, "Report is ready within a minute after Stop", wait.toFixed(0) + " s");
  p.notes.push("      waited " + wait.toFixed(0) + " s after Stop; " + j.transcript.length + " characters");
  p.checkWords(j.transcript, min * 60, { slack: 15 });
  const c = new Set(covered(j.minutes)).size;
  p.check(c > min * 60 * 0.97, "The report is based on the whole meeting", c + " s of " + min * 60);
  p.check(!(j.warnings || []).length, "No warnings on the report", (j.warnings || []).join("; "));
  const b = (await p.page.evaluate(async () => { const s = await navigator.storage.estimate(); return s.usage; })) / 1e6;
  p.notes.push("      storage used: " + b.toFixed(0) + " MB; diagnostics: " + ((await p.diag()).slice(-4).join(" / ") || "none"));
  await p.reopen(); p.check((await p.jobs())[0].minutes, "The report is still there after reopening");
}
