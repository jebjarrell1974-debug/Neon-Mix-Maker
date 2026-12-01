// NEON MIX MAKER's analysis worker: track and stem analysis off the page's
// main thread (see analysis.js). Big arrays come in and go back transferred,
// never copied.
"use strict";
importScripts("/static/structure.js", "/static/analysis.js");

onmessage = (e) => {
  const m = e.data;
  try {
    const r = self.neonRunAnalysis(m);
    const t = new Set();
    if (r.L) t.add(r.L.buffer);
    if (r.R) t.add(r.R.buffer);
    if (r.an && r.an.peaks) for (const k of ["amp", "low", "high"]) t.add(r.an.peaks[k].buffer);
    if (r.stem) { t.add(r.stem.L.buffer); t.add(r.stem.R.buffer); }
    if (r.peak) t.add(r.peak.buffer);
    postMessage(Object.assign({ id: m.id }, r), [...t]);
  } catch (err) {
    postMessage({ id: m.id, error: String(err && err.message || err) });
  }
};
