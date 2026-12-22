// Release names. People see the name ("MIA: Name Tag"); the number stays in
// Settings and the problem report for troubleshooting.
//
// To ship an update: add a line at the TOP here with a new short, cute name that
// hints at what changed, and change CACHE_NAME in sw.js to the same number.
(() => {
  "use strict";
  const RELEASES = [
    { number: "0.28.0", name: "Fact Check", what: "MIA points out numbers and names in a report that aren't in the transcript, so you know what to check." },
    { number: "0.27.0", name: "Safety Net", what: "Tested like a real user: a double tap, a deleted job or a Groq outage no longer cause trouble, and a finished report is never lost." },
    { number: "0.26.0", name: "One Tap", what: "A simpler Record screen: just tap Start. To use an audio file, open Agent." },
    { number: "0.25.0", name: "Name Tag", what: "Every MIA update now has its own name." },
    { number: "0.24.0", name: "Full Tank", what: "OpenAI credit shows as a bar on the Record screen." },
    { number: "0.23.0", name: "Fuel Light", what: "MIA warns you before OpenAI credit runs out." },
    { number: "0.22.0", name: "Big Day", what: "Ready for real meetings: OpenAI listens first, and work survives a lost connection." },
    { number: "0.21.1", name: "Spare Key", what: "MIA keeps your Groq key when Groq can't be reached." },
    { number: "0.21.0", name: "Copycat", what: "Copied minutes keep their formatting." },
    { number: "0.20.0", name: "Head Start", what: "Transcribes while you record, so the wait after Stop is short." },
    { number: "0.19.0", name: "Tidy Up", what: "Settings are grouped and easier to find." },
    { number: "0.18.0", name: "Night Owl", what: "Quiet screen: a plain dark cover while recording." }
  ];
  const now = RELEASES[0];
  window.MIARelease = { number: now.number, name: now.name };

  const $ = id => document.getElementById(id);
  const add = (parent, tag, text) => {
    const node = document.createElement(tag);
    node.textContent = text;
    parent.append(node);
  };

  $("releaseHeading").textContent = "MIA: " + now.name;
  $("releaseNow").textContent = now.what;
  $("releaseNumber").textContent = "MIA: " + now.name + " · v" + now.number;
  for (const release of RELEASES.slice(1)) {
    const item = document.createElement("li");
    add(item, "strong", release.name);
    add(item, "span", release.what);
    $("releasePast").append(item);
  }
  for (const label of document.querySelectorAll(".ver")) {
    label.textContent = "MIA: " + now.name;
    label.addEventListener("click", () => $("releaseDialog").showModal());
  }
  $("releaseClose").addEventListener("click", () => $("releaseDialog").close());
})();
