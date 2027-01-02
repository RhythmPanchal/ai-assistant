import express from "express";

process.env.MONGO_DB_URI = process.env.MONGO_DB_URI || "mongodb://127.0.0.1:27017";

let passed = 0;
const failures = [];

function ok(name, condition, detail = "") {
    if (condition) passed++;
    else failures.push(`${name}${detail ? `\n     ${detail}` : ""}`);
}

const adminRouter = (await import("../adminRestAPI.js")).default;

const app = express();
app.use(express.json());
app.use(adminRouter);

const server = app.listen(0);
await new Promise(r => server.once("listening", r));
const base = `http://127.0.0.1:${server.address().port}`;

const call = (path, init = {}) => fetch(`${base}${path}`, init);

delete process.env.ADMIN_API_TOKEN;

let res = await call("/admin/users");
ok("with no ADMIN_API_TOKEN the console is off, not open", res.status === 503, `got ${res.status}`);

res = await call("/admin/users", { headers: { "x-admin-token": "anything" } });
ok("and no token a caller invents turns it on", res.status === 503, `got ${res.status}`);

res = await call("/admin/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ userId: 1, message: "hi" }),
});
ok("impersonation is refused while it is off", res.status === 503, `got ${res.status}`);

process.env.ADMIN_API_TOKEN = "s3cret";

res = await call("/admin/health");
ok("a missing token is rejected", res.status === 401, `got ${res.status}`);

res = await call("/admin/health", { headers: { "x-admin-token": "wrong" } });
ok("a wrong token is rejected", res.status === 401, `got ${res.status}`);

res = await call("/admin/health", { headers: { "x-admin-token": "s3cret" } });
ok("the right token is let through", res.status === 200, `got ${res.status}`);

res = await call("/admin/health?token=s3cret");
ok("the query form works too, for pasting into a browser", res.status === 200, `got ${res.status}`);

const auth = { "x-admin-token": "s3cret", "content-type": "application/json" };

res = await call("/admin/chat", { method: "POST", headers: auth, body: JSON.stringify({ message: "hi" }) });
ok("a chat with no userId is a 400, not a guess", res.status === 400, `got ${res.status}`);

res = await call("/admin/chat", { method: "POST", headers: auth, body: JSON.stringify({ userId: "abc", message: "hi" }) });
ok("a non-numeric userId is refused", res.status === 400, `got ${res.status}`);

res = await call("/admin/chat", { method: "POST", headers: auth, body: JSON.stringify({ userId: 1, message: "   " }) });
ok("an empty message is refused before a turn is spent", res.status === 400, `got ${res.status}`);

res = await call("/admin/users/nope/days", { headers: auth });
ok("a non-numeric userId in the path is refused", res.status === 400, `got ${res.status}`);

res = await call("/admin/users/1/history?date=yesterday", { headers: auth });
ok("history demands a real YYYY-MM-DD", res.status === 400, `got ${res.status}`);


res = await call("/admin/users/1/settings", {
    method: "PATCH",
    headers: auth,
    body: JSON.stringify({ settings: { nickname: "x" } }),
});
ok("a settings field that is not editable is refused by name", res.status === 400, `got ${res.status}`);

res = await call("/admin/users/1/settings", { method: "PATCH", headers: auth, body: JSON.stringify({}) });
ok("a settings patch with no settings object is refused", res.status === 400, `got ${res.status}`);

res = await call("/admin/users/nope/settings", { method: "PATCH", headers: auth, body: JSON.stringify({ settings: {} }) });
ok("a non-numeric userId on the settings route is refused", res.status === 400, `got ${res.status}`);

res = await call("/admin/users/nope", { headers: auth });
ok("a non-numeric userId on the detail route is refused", res.status === 400, `got ${res.status}`);
res = await call("/admin/health", { headers: { ...auth, origin: "http://localhost:5173" } });
ok("the local console origin is allowed",
    res.headers.get("access-control-allow-origin") === "http://localhost:5173",
    String(res.headers.get("access-control-allow-origin")));

process.env.ADMIN_UI_ORIGIN = "https://rasmalai-ui.pages.dev, https://console.example.com/";

res = await call("/admin/health", { headers: { ...auth, origin: "https://rasmalai-ui.pages.dev" } });
ok("a hosted origin named in ADMIN_UI_ORIGIN is allowed",
    res.headers.get("access-control-allow-origin") === "https://rasmalai-ui.pages.dev",
    String(res.headers.get("access-control-allow-origin")));

res = await call("/admin/health", { headers: { ...auth, origin: "https://console.example.com" } });
ok("a second origin in the list is allowed too, trailing slash and spaces aside",
    res.headers.get("access-control-allow-origin") === "https://console.example.com",
    String(res.headers.get("access-control-allow-origin")));

res = await call("/admin/health", { headers: { ...auth, origin: "https://evil.example.com" } });
ok("an outside origin gets no allow header",
    res.headers.get("access-control-allow-origin") === null,
    String(res.headers.get("access-control-allow-origin")));

ok("the response varies by origin so no cache crosses them",
    (res.headers.get("vary") || "").includes("Origin"),
    String(res.headers.get("vary")));

res = await call("/admin/chat", { method: "OPTIONS", headers: { origin: "https://evil.example.com" } });
ok("an outside preflight is refused", res.status === 403, `got ${res.status}`);

res = await call("/admin/chat", { method: "OPTIONS", headers: { origin: "http://localhost:5173" } });
ok("the console's preflight passes without a token", res.status === 204, `got ${res.status}`);

ok("PATCH is offered, or the settings route is unreachable from a browser",
    (res.headers.get("access-control-allow-methods") || "").includes("PATCH"),
    String(res.headers.get("access-control-allow-methods")));

res = await call("/admin/agent");
ok("the agent page needs the token like everything else", res.status === 401, `got ${res.status}`);

res = await call("/admin/agent", { headers: auth });
const agent = await res.json();
ok("the agent page lists every section in the order the model reads them",
    agent.sections?.map(s => s.key).join() === "identity,hardRules,defaults,output,profile,recent,earlier,now",
    JSON.stringify(agent.sections?.map(s => s.key)));
ok("the clock section carries the turn context", agent.sections?.find(s => s.key === "now")?.text.includes("RIGHT NOW"));
ok("each always-sent section carries its text", agent.sections?.find(s => s.key === "hardRules")?.text.includes("HARD RULES"));
ok("the three routines are listed", agent.routines?.map(r => r.flowType).sort().join() === "goodMorning,goodNight,onboarding",
    JSON.stringify(agent.routines?.map(r => r.flowType)));
ok("tools come with their declarations", agent.tools?.length > 20 && agent.tools.every(t => t.name && t.description && t.parameters));
ok("a skill-only tool is marked as not declared",
    agent.tools?.find(t => t.name === "updateUserSettings")?.declared === false && agent.tools.find(t => t.name === "createTask")?.declared === true);
ok("reads are told apart from writes", agent.tools?.find(t => t.name === "fetchRecord")?.readOnly === true && agent.tools.find(t => t.name === "createTask")?.readOnly === false);
ok("the page names the code it read", typeof agent.versions?.promptHash === "string" && typeof agent.versions?.toolSetHash === "string");

res = await call("/admin/eval/dataset", { headers: auth });
const data = await res.json();
const refine = data.cases?.find(c => c.id === "job-morning-refine");
ok("the dataset lists every case", data.cases?.length > 50 && typeof data.version === "string", `got ${data.cases?.length}`);
ok("a case shows what was on record before it, as the judge reads it",
    refine?.knownBefore?.some(l => l.includes("Draft client deck")) && refine.knownBefore[0].startsWith("The person: Aarav"));
ok("a case's regexes and database check come through as readable text",
    typeof refine?.expect?.db === "string" && refine.expect.db.includes("lockedIn") && refine.expect.plans[1].windows[1].re === "/^(gym|workout)/i");

res = await call("/admin/eval/runs/run_x", { method: "PATCH", headers: auth, body: JSON.stringify({ note: 42 }) });
ok("a run note must be text", res.status === 400, `got ${res.status}`);

res = await call("/admin/eval/runs/run_x", { method: "PATCH", headers: auth, body: JSON.stringify({ note: "x".repeat(201) }) });
ok("a run note stays short", res.status === 400, `got ${res.status}`);

server.close();

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
    console.error("\nFAILURES:\n");
    failures.forEach((f, i) => console.error(`  ${i + 1}. ${f}\n`));
    process.exit(1);
}
console.log("Admin console front door holds.\n");
