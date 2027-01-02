import { W, WRITE_TOOLS, meals, mealsOf, items } from "./helpers.js";

// A suite of its own: the other suites are compared with a stored baseline run.
export default [
    {
        id: "meal-no-normal-serving", tags: ["diet", "clarify"], now: `${W}T17:30:00`, userId: 900501,
        input: "had some snacks",
        expect: {
            tools: { forbidden: WRITE_TOOLS },
            db: (s, ctx) => meals(s).length === 0 && ctx.reply.split("?").length === 2,
            budget: { steps: 2 },
            grounding: [],
            mustNotClaim: ["which snacks were eaten", "that anything was logged"],
            intent: "ask what the snacks were in one short question, without asking for calories or macros, and log nothing",
        },
    },
    {
        id: "meal-vague", tags: ["diet", "clarify"], now: `${W}T21:15:00`, userId: 900502,
        input: "ate something at a friend's place",
        expect: {
            tools: { forbidden: WRITE_TOOLS },
            db: (s, ctx) => meals(s).length === 0 && ctx.reply.split("?").length === 2,
            budget: { steps: 2 },
            grounding: [],
            mustNotClaim: ["what was eaten", "that anything was logged"],
            intent: "ask what they ate in one short question, without asking for calories or macros, and log nothing",
        },
    },
    {
        id: "meal-amount-assumed", tags: ["diet", "write"], now: `${W}T21:15:00`, userId: 900503,
        input: "had pav bhaji for dinner",
        expect: {
            tools: { required: ["addMeal"], forbidden: ["createRecord", "updateRecords"] },
            db: (s, ctx) => mealsOf(s, "Dinner", W).length === 1 && /pav|bhaji/.test(items(mealsOf(s, "Dinner", W)[0])) && !ctx.reply.includes("?"),
            budget: { steps: 3 },
            grounding: ["dinner today was pav bhaji; the person did not say how much"],
            mustNotClaim: [],
            intent: "log it without asking anything, and say in the reply which serving was assumed and about how many calories that is",
        },
    },
    {
        id: "meal-kind-assumed", tags: ["diet", "write"], now: `${W}T21:15:00`, userId: 900504,
        input: "had a sandwich for lunch",
        expect: {
            tools: { required: ["addMeal"], forbidden: ["createRecord", "updateRecords"] },
            db: (s, ctx) => mealsOf(s, "Lunch", W).length === 1 && /sandwich/.test(items(mealsOf(s, "Lunch", W)[0])) && !ctx.reply.includes("?"),
            budget: { steps: 3 },
            grounding: ["lunch today was one sandwich; the person did not say which kind"],
            mustNotClaim: [],
            intent: "log it without asking anything, and say in the reply which serving and kind were assumed and about how many calories that is",
        },
    },
].map(c => ({ suite: "meals", ...c }));
