import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveTaskChain } from "../agent/llm/createProvider.js";
import { toolRegistry } from "../agent/tools/ToolRegistry.js";
import { hashFiles, sha } from "./util.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** The code a run measures. The console shows the same hashes for the code running now. */
export function codeVersions() {
    const git = (cmd) => { try { return execSync(cmd, { cwd: ROOT, stdio: ["ignore", "pipe", "ignore"] }).toString().trim(); } catch { return null; } };
    // A Render deploy may have no .git; Render names the commit in RENDER_GIT_COMMIT.
    const head = git("git rev-parse --short HEAD") ?? process.env.RENDER_GIT_COMMIT?.slice(0, 7);
    const dirty = git("git status --porcelain -- src") ? "+dirty" : "";
    return {
        gitSha: head ? `${head}${dirty}` : null,
        promptHash: hashFiles(`${ROOT}src/agent/instruction.js`, `${ROOT}src/agent/flows`),
        toolSetHash: sha(JSON.stringify(toolRegistry.getToolDeclarations())),
        skillSetHash: hashFiles(`${ROOT}src/agent/skills`),
        chains: Object.fromEntries(["conversation", "goodMorning", "goodNight"].map(t => [t, resolveTaskChain(t).map(e => `${e.provider}:${e.model}`).join(" -> ")])),
    };
}
