import assert from "node:assert/strict";
const day = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
let hits = 0;
globalThis.fetch = async (url) => {
  hits++;
  const q = decodeURIComponent(String(url));
  const rows = q.includes("American Thoracic")
    ? [{ title: "ATS workshop report on sepsis registries", pmid: "1", firstPublicationDate: day(2), journalTitle: "J" }, { title: "ATS clinical practice guideline on pneumonia", pmid: "2", firstPublicationDate: day(400), journalTitle: "J" }]
    : [];
  return { ok: true, json: async () => ({ resultList: { result: rows } }) };
};
const { liveUpdates } = await import("./live-updates.js");
const u = liveUpdates(); await u.refresh();
const ats = u.items().filter((x) => x.lane === "ATS");
assert.equal(ats[0].fresh, true, "the live paper comes before the fixed society page");
assert.equal(ats[0].href, "https://pubmed.ncbi.nlm.nih.gov/1/", "the newest paper wins over an older guideline-style title");
assert.equal(ats[0].breaking, true, "a paper from the last 30 days is NEW");
assert.equal(u.items()[0].lane, "ATS", "NEW items lead the list");
assert.ok(hits >= 6, "every society is asked");
console.log("live-updates ok"); process.exit(0);
