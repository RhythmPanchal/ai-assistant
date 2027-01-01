// Usage: node .claude/skills/task/scripts/run-tests.mjs [name-filter]
import { execFile, execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const PARALLEL = 4;
const TEST_TIMEOUT_MS = 120_000;
const LOCK_WAIT_MS = 10 * 60_000;

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
process.chdir(git("rev-parse", "--show-toplevel"));

// Database tests use fixed database names, so only one worktree may test at a time.
const lock = join(resolve(git("rev-parse", "--git-common-dir")), "task-tests.lock");

function holderIsAlive() {
    try {
        process.kill(Number(readFileSync(lock, "utf8")), 0);
        return true;
    } catch (err) {
        return err.code === "EPERM";
    }
}

async function acquireLock() {
    const deadline = Date.now() + LOCK_WAIT_MS;
    let announced = false;
    while (true) {
        try {
            writeFileSync(lock, String(process.pid), { flag: "wx" });
            return;
        } catch (err) {
            if (err.code !== "EEXIST") throw err;
        }
        if (!holderIsAlive()) {
            rmSync(lock, { force: true });
            continue;
        }
        if (Date.now() > deadline) throw new Error(`Another task has held ${lock} for 10 minutes.`);
        if (!announced) console.log("Waiting for another task's tests to finish...");
        announced = true;
        await new Promise((r) => setTimeout(r, 1000));
    }
}

const filter = process.argv[2] ?? "";
const files = JSON.parse(readFileSync("package.json", "utf8")).scripts.test
    .split("&&")
    .map((command) => command.trim().replace(/^node\s+/, ""))
    .filter((file) => file.includes(filter));

if (!files.length) {
    console.error(`No test in "npm test" matches "${filter}".`);
    process.exit(1);
}

await acquireLock();
process.on("exit", () => rmSync(lock, { force: true }));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(130));

const started = Date.now();
const queue = [...files];
const failures = [];

await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let file = queue.shift(); file; file = queue.shift()) {
        try {
            await run(process.execPath, [file], { timeout: TEST_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
        } catch (err) {
            const reason = err.killed ? `timed out after ${TEST_TIMEOUT_MS / 1000}s` : `exit ${err.code}`;
            failures.push({ file, reason, output: `${err.stdout ?? ""}${err.stderr ?? ""}` });
        }
    }
}));

for (const { file, reason, output } of failures) {
    console.log(`\nFAIL ${file} (${reason})\n${output.trim().split("\n").slice(-40).join("\n")}`);
}
console.log(`\n${files.length - failures.length}/${files.length} test files passed in ${((Date.now() - started) / 1000).toFixed(0)}s`);
for (const { file } of failures) console.log(`  failed: ${file}`);
process.exit(failures.length ? 1 : 0);
