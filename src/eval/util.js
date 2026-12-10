import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

export const EVAL_DB = "Rasmalai-eval";

/** Run fn over items with at most n in flight; results keep item order. */
export async function pool(items, n, fn) {
    const out = new Array(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const i = next++;
            out[i] = await fn(items[i], i);
        }
    };
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
    return out;
}

export function flags(argv = process.argv.slice(2)) {
    const get = (name, fallback = null) => {
        const i = argv.indexOf(`--${name}`);
        return i === -1 || argv[i + 1]?.startsWith("--") ? fallback : argv[i + 1] ?? fallback;
    };
    return { get, has: (name) => argv.includes(`--${name}`), positional: argv.filter((a, i) => !a.startsWith("--") && !argv[i - 1]?.startsWith("--")) };
}

export const sha = (text) => createHash("sha256").update(text).digest("hex").slice(0, 12);

/** Hash of every .js/.md file under the given paths, in a stable order. */
export function hashFiles(...paths) {
    const files = [];
    const walk = (p) => {
        let entries;
        try { entries = readdirSync(p, { withFileTypes: true }); } catch { files.push(p); return; }
        for (const e of entries) walk(path.join(p, e.name));
    };
    paths.forEach(walk);
    return sha(files.filter(f => /\.(js|md)$/.test(f)).sort().map(f => `${f}\n${readFileSync(f, "utf8")}`).join("\n"));
}

export const truncate = (value, max = 3000) => {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return text && text.length > max ? `${text.slice(0, max)}…(truncated)` : text;
};
