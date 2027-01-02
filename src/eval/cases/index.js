import { fileURLToPath } from "node:url";
import chat from "./chat.js";
import tools from "./tools.js";
import multiturn from "./multiturn.js";
import morning from "./morning.js";
import night from "./night.js";
import meals from "./meals.js";
import { hashFiles } from "../util.js";

export const ALL_CASES = [...chat, ...tools, ...multiturn, ...morning, ...night, ...meals];
export const DATASET_VERSION = hashFiles(fileURLToPath(new URL(".", import.meta.url)));

// Repeats run as userId + 10000 × repeat, so case ids must stay below 910000.
for (const [i, c] of ALL_CASES.entries()) {
    const dup = ALL_CASES.findIndex(o => o.id === c.id || o.userId === c.userId);
    if (dup !== i) throw new Error(`eval case ${c.id}: id or userId ${c.userId} is not unique`);
    if (c.userId < 900100 || c.userId >= 910000) throw new Error(`eval case ${c.id}: userId must be in 900100–909999`);
    if (!c.expect?.intent) throw new Error(`eval case ${c.id}: expect.intent is required — it is what the judge grades against`);
}

export function loadCases({ suites = null, only = null } = {}) {
    const picked = ALL_CASES.filter(c => (!suites || suites.includes(c.suite)) && (!only || only.includes(c.id)));
    if (!picked.length) throw new Error(`no eval cases match suites=${suites} only=${only}`);
    return picked;
}
