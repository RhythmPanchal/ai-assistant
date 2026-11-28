// Read-only report of production turn metrics: latency, reliability, tool errors, cost, data quality.
// Usage: node src/test/analyzeTurns.js [dbName]   (default Rasmalai-prod; never writes)
import "dotenv/config";

process.env.MONGODB_DB_NAME = process.argv[2] || "Rasmalai-prod";
const { getDB } = await import("../tools/mongo/mongoClient.js");

const db = await getDB();

const pct = (a, p) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)] : null;
};
const sec = (ms) => (ms / 1000).toFixed(1) + "s";
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const ratio = (n, d) => (d ? `${n}/${d} (${((100 * n) / d).toFixed(1)}%)` : "n/a");
const month = (d) => new Date(d).toISOString().slice(0, 7);
const latency = (a) =>
  a.length
    ? `n=${String(a.length).padStart(4)}  p50=${sec(pct(a, 0.5))}  p90=${sec(pct(a, 0.9))}  p95=${sec(pct(a, 0.95))}  max=${sec(Math.max(...a))}  mean=${sec(mean(a))}`
    : "n=0";
const groupBy = (rows, key) => rows.reduce((o, r) => ((o[key(r)] ??= []).push(r), o), {});

// a1a92a4 — timeouts, schema tool removed, parallel batching rule
const FIX_DAY = new Date("2026-09-28T00:00:00Z");
// a081ada — protein/carbs/fat required on every logged diet item
const MACRO_FIX_DAY = new Date("2026-09-27T00:00:00Z");

const turns = await db
  .collection("chatHistory")
  .find({ "llmConversationMetadata.durationMs": { $exists: true } }, { projection: { source: 1, createdAt: 1, messages: 1, llmConversationMetadata: 1 } })
  .toArray();
const meta = (t) => t.llmConversationMetadata;
const isChat = (t) => !/Job$/.test(t.source || "");

console.log(`TURNS  ${turns.length}  ${month(Math.min(...turns.map((t) => new Date(t.createdAt))))} → ${month(Math.max(...turns.map((t) => new Date(t.createdAt))))}  db=${process.env.MONGODB_DB_NAME}`);

console.log("\nLATENCY — user chat turns, by month");
const chat = turns.filter(isChat);
const byMonth = groupBy(chat, (t) => month(t.createdAt));
for (const k of Object.keys(byMonth).sort()) console.log(" ", k, latency(byMonth[k].map((t) => meta(t).durationMs)));

console.log("\nLATENCY — before / after the 2026-09-28 fix");
for (const [name, rows] of [["all turns", turns], ["user chat", chat], ["routine jobs", turns.filter((t) => !isChat(t))]]) {
  console.log(` ${name}`);
  console.log("   before", latency(rows.filter((t) => new Date(t.createdAt) < FIX_DAY).map((t) => meta(t).durationMs)));
  console.log("   after ", latency(rows.filter((t) => new Date(t.createdAt) >= FIX_DAY).map((t) => meta(t).durationMs)));
}

console.log("\nLATENCY — by source");
for (const [s, rows] of Object.entries(groupBy(turns, (t) => t.source || "?"))) console.log(" ", s.padEnd(20), latency(rows.map((t) => meta(t).durationMs)));

console.log("\nRELIABILITY");
console.log("  turns completed       ", ratio(turns.filter((t) => meta(t).outcome === "ok").length, turns.length));
const attempts = turns.flatMap((t) => meta(t).attempts || []);
console.log("  provider attempts ok  ", ratio(attempts.filter((a) => a.ok).length, attempts.length));
for (const side of ["before", "after"]) {
  const rows = turns.filter((t) => (new Date(t.createdAt) < FIX_DAY) === (side === "before"));
  const fellBack = rows.filter((t) => (meta(t).attempts || []).filter((a) => !a.ok).length > 0).length;
  console.log(`  turns needing fallback (${side}) `, ratio(fellBack, rows.length), ` attempts/turn ${mean(rows.map((t) => (meta(t).attempts || []).length)).toFixed(2)}  steps/turn ${mean(rows.map((t) => meta(t).steps || 0)).toFixed(2)}`);
}
console.log("  turns over 200s       ", turns.filter((t) => meta(t).durationMs > 200000).length, "— by month:", Object.entries(groupBy(turns.filter((t) => meta(t).durationMs > 200000), (t) => month(t.createdAt))).map(([k, v]) => `${k}:${v.length}`).join(" "));

console.log("\nTOOL CALLS — success rate by month");
const toolRows = turns.flatMap((t) => (t.messages || []).filter((m) => m.role === "tool").map((m) => ({ ...m, at: t.createdAt })));
const failed = (m) => m.result?.success === false || m.result?.error != null;
for (const [k, rows] of Object.entries(groupBy(toolRows, (m) => month(m.at))).sort()) {
  console.log(" ", k, ratio(rows.filter((m) => !failed(m)).length, rows.length), ` median tool ${rows.length ? Math.round(pct(rows.map((m) => m.durationMs || 0), 0.5)) : 0}ms`);
}
const failedByTool = Object.entries(groupBy(toolRows.filter(failed), (m) => m.toolName)).map(([k, v]) => [k, v.length]).sort((a, b) => b[1] - a[1]).slice(0, 5);
console.log("  most-failing tools    ", failedByTool.map(([k, n]) => `${k}:${n}`).join("  "));

console.log("\nTOKENS AND COST — by month");
for (const [k, rows] of Object.entries(groupBy(turns, (t) => month(t.createdAt))).sort()) {
  const priced = rows.filter((t) => meta(t).cost?.priced);
  console.log(" ", k, `input/turn ${Math.round(mean(rows.map((t) => meta(t).tokens?.input || 0)))}`, ` list $/turn ${mean(priced.map((t) => meta(t).cost.listUsd || 0)).toFixed(4)}`, ` billed $ total ${rows.reduce((s, t) => s + (meta(t).cost?.billedUsd || 0), 0).toFixed(2)}`);
}

console.log("\nSCHEDULER — triggerJob outcomes");
const jobs = await db.collection("triggerJob").aggregate([{ $group: { _id: "$status", n: { $sum: 1 } } }]).toArray();
console.log(" ", jobs.map((j) => `${j._id}:${j.n}`).join("  "));

console.log("\nDATA QUALITY — diet days whose macro totals are all zero");
const diet = await db.collection("dietRegister").find({ dailyTotals: { $exists: true } }, { projection: { date: 1, createdAt: 1, dailyTotals: 1 } }).toArray();
const allZero = (d) => !d.dailyTotals.protein && !d.dailyTotals.carbs && !d.dailyTotals.fat;
const dateOf = (d) => new Date(d.date || d.createdAt);
for (const side of ["before", "after"]) {
  const rows = diet.filter((d) => (dateOf(d) < MACRO_FIX_DAY) === (side === "before"));
  console.log(`  ${side} 2026-09-27`.padEnd(22), ratio(rows.filter(allZero).length, rows.length));
}

process.exit(0);
