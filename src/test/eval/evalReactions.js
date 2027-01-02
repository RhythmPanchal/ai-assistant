/**
 * Hand-run:  node src/test/eval/evalReactions.js
 *            node src/test/eval/evalReactions.js --repeat 3
 *            node src/test/eval/evalReactions.js --model <id>
 *            node src/test/eval/evalReactions.js --provider gemini --model <id>
 *
 * Runs every message in reactionSamples.js through the real emoji picker and
 * exits 1 if any run misses a limit. Use it before changing the picker's prompt
 * or model. Spends 46 requests per repeat; no database and no Telegram.
 *
 * The production settings apply to every model, so the result is what production
 * would do. A model that refuses them fails every pick.
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { pickReaction } from "../../agent/reaction.js";
import { listProviders } from "../../agent/llm/createProvider.js";
import { agentConfig } from "../../config/agent.config.js";
import { EMOJI, HANDOVERS, SAMPLES } from "./reactionSamples.js";

const KEY_ENV = {
    anthropic: "CLAUDE_API_KEY",
    gemini: "GEMINI_API_KEY",
    groq: "GROQ_API_KEY",
    cohere: "COHERE_API_KEY",
    openrouter: "OPENROUTER_API_KEY",
};

function refuse(message) {
    console.error(message);
    process.exit(1);
}

function readArgs() {
    try {
        return parseArgs({
            options: {
                repeat: { type: "string", default: "1" },
                provider: { type: "string" },
                model: { type: "string" },
            },
        }).values;
    } catch (err) {
        return refuse(err.message);
    }
}

const args = readArgs();
if (!/^[1-9]\d*$/.test(args.repeat)) refuse(`--repeat must be a whole number of at least 1, got "${args.repeat}"`);
if (args.model === "") refuse("--model needs a model id");
if (args.provider !== undefined && !args.model) refuse("--provider needs --model");

const { provider = agentConfig.llm.reaction.provider, model = agentConfig.llm.reaction.model } = args;
if (!listProviders().includes(provider)) refuse(`Unknown provider "${provider}". Known: ${listProviders().join(", ")}`);
if (KEY_ENV[provider] && !process.env[KEY_ENV[provider]]) refuse(`${KEY_ENV[provider]} is not set`);
agentConfig.llm.reaction = { ...agentConfig.llm.reaction, provider, model };

const toCase = (group) => ([key, lang, text]) => ({ group, key, lang, text, want: key && EMOJI[key] });
const cases = [...SAMPLES.map(toCase("sample")), ...HANDOVERS.map(toCase("handover"))];

const pickerSource = readFileSync(new URL("../../agent/reaction.js", import.meta.url), "utf8");
const leaked = cases.filter(c => pickerSource.includes(c.text));
if (leaked.length) refuse(`In the picker's prompt, so the score would mean nothing: ${leaked.map(c => `"${c.text}"`).join(", ")}`);

async function runOnce() {
    const results = [];
    const log = console.log;
    console.log = () => {}; // the picker logs a line per pick
    for (const c of cases) {
        let result;
        const reaction = await pickReaction(c.text, { onResult: (r) => { result = r; } });
        results.push({ ...c, ...result, got: reaction?.emoji ?? null });
        process.stdout.write(".");
    }
    console.log = log;
    return results;
}

function median(numbers) {
    const sorted = [...numbers].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function score(results) {
    const samples = results.filter(r => r.group === "sample");
    const expected = samples.filter(r => r.want && r.got === r.want).length;
    const none = samples.filter(r => !r.want && r.outcome === "none").length;
    const cheerful = samples.filter(r =>
        ["sad", "cry", "hug"].includes(r.key) && [EMOJI.yay, EMOJI.laugh].includes(r.got)).length;
    const handovers = results.filter(r => r.group === "handover" && r.got === r.want).length;
    const ms = median(results.map(r => r.latencyMs));
    return [
        { ok: expected >= 20, label: `expected emoji ${expected}/24 (at least 20)` },
        { ok: none >= 11, label: `chosen none ${none}/12 (at least 11)` },
        { ok: cheerful === 0, label: `party or laughing emoji on sad, crying or hugging: ${cheerful} (must be 0)` },
        { ok: handovers >= 9, label: `hand-overs given a thumbs up ${handovers}/10 (at least 9)` },
        { ok: ms < 2000, label: `median time ${Math.round(ms)}ms (under 2000ms)` },
    ];
}

function averageCost(results) {
    const costs = results.map(r => r.listUsd).filter(usd => usd !== null);
    if (!costs.length) return "unpriced";
    return `$${(costs.reduce((a, b) => a + b, 0) / costs.length).toFixed(6)} per message`;
}

const repeat = Number(args.repeat);
console.log(`EMOJI PICKER EVAL: ${provider}:${model}, ${cases.length} messages x ${repeat}`);

let passed = 0;
for (let run = 1; run <= repeat; run++) {
    const results = await runOnce();
    const checks = score(results);
    if (checks.every(c => c.ok)) passed++;

    console.log(`\n\nRun ${run}`);
    for (const c of checks) console.log(`  ${c.ok ? "ok  " : "MISS"}  ${c.label}`);
    console.log(`  failed picks ${results.filter(r => r.outcome === "failed").length}, cost ${averageCost(results)}`);
    for (const r of results.filter(r => r.outcome === "failed" || r.got !== r.want)) {
        const got = r.outcome === "failed" ? `failed: ${r.reason}` : r.got ?? "none";
        console.log(`  ✗ [${r.lang}] "${r.text}" wanted ${r.want ?? "none"}, got ${got}`);
    }
}

console.log(`\n${passed}/${repeat} runs met every limit`);
process.exit(passed === repeat ? 0 : 1);
