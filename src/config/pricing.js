/**
 * List prices per model, for costing a turn.
 *
 * WHY THIS IS IN THE SOURCE TREE. CLAUDE.md keeps rate limits and capability
 * data in scratch/docs/Models_Usage, which is gitignored — the runtime cannot
 * read it, and a worktree or deploy does not have it at all. Costing has to
 * happen at request time, so the table lives here instead, dated, as data with
 * no logic in it. Treat PRICING_AS_OF as an expiry date, not a comment.
 *
 * WHAT THE NUMBERS MEAN. What a turn costs at published rates. Anthropic is
 * paid; some fallback models run on a free tier and charge $0, and for those
 * this is what the same turn WOULD cost.
 *
 * SOURCE. Each provider's own price page, except where an entry says it came
 * from OpenRouter's listing. `cachedIn` comes only from the provider itself.
 * Keyed provider:model, because the same model costs differently per host.
 * A model with no entry is priced: false and costs null — never a silent zero.
 */

export const PRICING_AS_OF = "2027-01-02";

/**
 * USD per MILLION tokens. Every entry states `cachedIn`; null means the provider
 * publishes no cached price, so cached tokens are charged at the input rate and
 * the cost is marked cachePriced: false. `cacheWriteIn` is set only where a
 * write costs more than plain input.
 */
export const PRICES = {
    // platform.claude.com/docs/en/about-claude/pricing. Writes are the 5 minute
    // rate, the only lifetime we ask for.
    //
    // Haiku 5.5 is priced in two tiers and these are the under-100K-token
    // ones. A request averages 20,900 tokens and the largest was 32,781, so
    // that is the tier every request actually pays; a prompt that ever crossed
    // 100K would be under-reported fivefold, which is the one case to revisit
    // this entry for.
    "anthropic:claude-haiku-5-5": { in: 0.10, out: 0.50, cachedIn: 0.01, cacheWriteIn: 0.125 },
    "anthropic:claude-haiku-4-5": { in: 1.00, out: 5.00, cachedIn: 0.10, cacheWriteIn: 1.25 },
    // The eval judge only; in no agent chain.
    "anthropic:claude-sonnet-5-5": { in: 2.00, out: 10.00, cachedIn: 0.10, cacheWriteIn: 2.50 },

    // ai.google.dev/gemini-api/docs/pricing, paid tier.
    "gemini:gemini-3.5-flash-lite": { in: 0.30, out: 2.50, cachedIn: 0.03 },
    "gemini:gemini-3.1-flash-lite": { in: 0.25, out: 1.50, cachedIn: 0.025 },
    "gemini:gemini-2.5-flash-lite": { in: 0.10, out: 0.40, cachedIn: 0.01 },
    // Google serves and bills this as 3.5 Flash-Lite now.
    "gemini:gemini-2.5-flash": { in: 0.30, out: 2.50, cachedIn: 0.03 },
    // No longer on that page: Google routes it to 3.6 Flash without saying at
    // which rate. in and out are the old ones, from OpenRouter's listing.
    "gemini:gemini-3.5-flash": { in: 1.50, out: 9.00, cachedIn: null },

    // console.groq.com/docs/model/openai/gpt-oss-120b
    "groq:openai/gpt-oss-120b": { in: 0.33, out: 0.71, cachedIn: 0.17 },

    // OpenRouter's ":free" tier bills nothing. Zero here is the real price,
    // not a missing entry — which is why unknown models use null instead.
    "openrouter:nvidia/nemotron-3-super-120b-a12b:free": { in: 0, out: 0, cachedIn: 0 },
    "openrouter:openai/gpt-oss-20b:free": { in: 0, out: 0, cachedIn: 0 },

    // Runs on the user's own machine.
    "ollama:llama3.1": { in: 0, out: 0, cachedIn: 0 },

    // in and out from OpenRouter's listing, cohere/command-a. cohere.com/pricing
    // and docs.cohere.com/reference/chat give no cached price.
    "cohere:command-a-03-2025": { in: 2.50, out: 10.00, cachedIn: null },

    // cohere:command-a-plus-05-2026 is deliberately absent — too new to have a
    // published price found. It costs null until someone fills it in, which is
    // visible as priced:false rather than a wrong number.
};

/** The rate card for a model, or null if we have no price for it. */
export function priceFor(provider, model) {
    return PRICES[`${provider}:${model}`] || null;
}

/**
 * What one request would cost at list price.
 * Returns { listUsd, priced, cachePriced } — listUsd is null exactly when priced
 * is false. cachePriced is false when cached tokens were charged at the full
 * input rate because no cached price is published.
 */
export function estimateCost(provider, model, usage) {
    const p = priceFor(provider, model);
    if (!p || !usage) return { listUsd: null, priced: false, cachePriced: true };

    // `cached` and `cacheWrite` are subsets of `input`; the rest pays full rate.
    const input = usage.input || 0;
    const cached = Math.min(usage.cached || 0, input);
    const cacheWrite = Math.min(usage.cacheWrite || 0, input - cached);

    const listUsd = (
        (input - cached - cacheWrite) * p.in +
        cached * (p.cachedIn ?? p.in) +
        cacheWrite * (p.cacheWriteIn ?? p.in) +
        (usage.output || 0) * p.out
    ) / 1e6;

    return { listUsd, priced: true, cachePriced: !(cached && p.cachedIn === null) };
}
