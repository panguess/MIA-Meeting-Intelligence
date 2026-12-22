# Measuring MIA's accuracy

Two questions: did MIA hear the words correctly, and does the report only say
what was said?

| What | Pass mark |
|---|---|
| Wrong characters in the transcript (clear voice, phone nearby) | 8% or less |
| English terms spelled in English | 90% or more |
| Numbers and dates | all correct |
| Key points present in the report | all |
| Numbers, names or decisions nobody said | none |

The marks are our own, not a certification. 8% leaves a small margin over the
4-7% that published tests report for most engines on clearly read Thai (FLEURS set,
arXiv 2611.41102, table 3). The same table shows 14-30% for a close microphone
in a real meeting and 40-85% for a far one, so a pass here says nothing about a
phone at the far end of a table.

## Without AI or credit

- `node tools/accuracy/test.mjs` checks `web/accuracy.js`: cutting audio in
  pauses, skipping silence, and spotting details that are not in the transcript.

## With one real recording

1. The user reads `script-th.txt` aloud into MIA (about 2 minutes). It contains
   mixed Thai and English, a budget that is corrected later, a task without a
   date, and a vendor choice that is NOT decided.
2. Save MIA's transcript and its report as two text files.
3. `node tools/accuracy/score.mjs transcript.txt report.txt`

The score compares words. It can't judge meaning, so a person reads the report too.

## What was measured on 22 Dec 2026

Real Thai voices from Google's FLEURS test set (each a different sentence read
aloud), transcribed by Whisper large-v3-turbo running on our own machine (int8,
no prompt). That is the model MIA uses when Whisper large-v3's free limit is
used up. It is NOT OpenAI's gpt-transcribe, which could not be reached.

| 42 clips of 8-20 s | Wrong characters |
|---|---|
| Not cut | 14.0% |
| Cut in two at a fixed time (as before v0.28.0) | 16.8% |
| Cut in two at a pause (v0.28.0) | 17.7% |

- Cutting costs accuracy. Cutting at a pause was NOT shown to be better: the
  difference (95% range -7.4 to +4.0 characters per clip) is within chance. It is
  kept because OpenAI's guide advises against splitting in mid-sentence.
- A 13-minute test in pieces of up to 28 s gave 34.6% (fixed) and 28.3% (pause),
  but errors near the cuts were the same (54%), so that gap is not due to the
  cut points. This runtime also dropped whole sentences in long pieces, so
  don't read these as the error rates of Groq or OpenAI.
