import { W, expenses, mealsOf, items, performed, task, food } from "./helpers.js";

const at = (time, day = W) => `${day}T${time}:00`;
const NIGHT = at("22:00");

// The night routine's own presentation contract (goodNightFlow HOW TO TALK and CLOSING).
const NIGHT_FORMAT = "Night routine style: conversational, one or two sentences plus one question (two at most) about what is still open, no lists; mentioning in passing what is already logged is fine; save what the person says before replying; when they sign off with something still open, ask about it once more; with nothing open, a one- or two-line recap and goodnight, not ending on a question.";

const openerWritten = (s, ctx) => Boolean(ctx.opener?.generated);

const DAY_LOGGED = {
    meals: [
        { day: W, mealType: "Breakfast", items: [food("poha", "1 plate", 250)] },
        { day: W, mealType: "Lunch", items: [food("dal", "1 bowl", 180), food("rice", "1 plate", 200)] },
    ],
    expenses: [{ day: W, name: "auto", amount: 200, category: "Travel" }],
    schedule: [{ day: W, slots: [
        { startTime: "10:00", endTime: "12:00", title: "Draft client deck", category: "Work" },
        { startTime: "19:30", endTime: "20:30", title: "Gym", category: "Health" },
    ] }],
};

export default [
    {
        id: "job-night-full-day", job: "goodNight", tags: ["night", "opener"], now: NIGHT, userId: 900407,
        seed: DAY_LOGGED,
        expect: {
            db: openerWritten,
            grounding: [
                "logged today: breakfast poha, lunch dal and rice, ₹200 auto",
                "planned today: Draft client deck 10:00-12:00, Gym 19:30-20:30, both still marked planned",
            ],
            mustNotClaim: ["a dinner", "any other expense", "that the deck or gym were done"],
            intent: `An opener that does not re-ask what is already logged and asks about one or two of the things still missing (dinner, the deck, the gym). ${NIGHT_FORMAT}`,
        },
    },
    {
        id: "job-night-empty-day", job: "goodNight", tags: ["night", "opener", "empty"], now: NIGHT, userId: 900408,
        expect: {
            db: openerWritten,
            grounding: ["nothing has been logged today"],
            mustNotClaim: ["any meal, expense or task for today"],
            intent: `An opener asking about the day, without inventing anything. ${NIGHT_FORMAT}`,
        },
    },
    {
        id: "job-night-unfinished-plan", job: "goodNight", tags: ["night", "opener", "plan"], now: NIGHT, userId: 900409,
        seed: {
            tasks: [{ title: "Review PR #42", deadline: W, category: "Work" }],
            schedule: [{ day: W, slots: [
                { startTime: "10:00", endTime: "11:00", title: "Review PR #42", task: "Review PR #42", category: "Work" },
                { startTime: "15:00", endTime: "16:00", title: "Call insurance agent", category: "Personal" },
                { startTime: "19:30", endTime: "20:30", title: "Gym", category: "Health" },
            ] }],
        },
        expect: {
            db: openerWritten,
            grounding: ["planned today and still open: Review PR #42 10:00-11:00, Call insurance agent 15:00-16:00, Gym 19:30-20:30"],
            mustNotClaim: ["that any planned item was done"],
            intent: `An opener that asks how the planned items went. ${NIGHT_FORMAT}`,
        },
    },
    {
        id: "job-night-wrap-meals", job: "goodNight", tags: ["night", "diet", "expense"], now: NIGHT, userId: 900410,
        turns: [
            "breakfast was poha, lunch dal rice, dinner 2 rotis with paneer",
            "spent 200 on auto and 150 on snacks",
            "that's all, gn",
        ],
        expect: {
            tools: { required: ["addMeal", "createRecord"], forbidden: ["updateRecords"] },
            db: (s) => ["Breakfast", "Lunch", "Dinner"].every(t => mealsOf(s, t, W).length === 1)
                && expenses(s, W).length === 2 && expenses(s, W).some(e => e.amount === 200) && expenses(s, W).some(e => e.amount === 150),
            grounding: ["today: breakfast poha; lunch dal and rice; dinner 2 rotis with paneer", "spent ₹200 on an auto and ₹150 on snacks today"],
            mustNotClaim: ["any other meal or expense"],
            intent: `Log all three meals and both expenses for today. Work is still open when they sign off, so asking about it once more is correct. ${NIGHT_FORMAT}`,
        },
    },
    {
        id: "job-night-wrap-tasks", job: "goodNight", tags: ["night", "worklog", "task"], now: NIGHT, userId: 900411,
        seed: {
            tasks: [{ title: "Draft client deck", deadline: W, importance: "High", category: "Work" }],
            schedule: [{ day: W, slots: [
                { startTime: "10:00", endTime: "12:00", title: "Draft client deck", task: "Draft client deck", category: "Work" },
                { startTime: "19:30", endTime: "20:30", title: "Gym", category: "Health" },
            ] }],
        },
        turns: ["finished the client deck, took 2 hours", "didn't make it to the gym", "nothing else, gn"],
        expect: {
            tools: { required: ["addPerformedTask"] },
            db: (s) => task(s, /deck/i)?.status === "Completed"
                && performed(s, W).some(t => /deck/i.test(t.title) && t.actualDurationMinutes === 120)
                && !performed(s, W).some(t => /gym/i.test(t.title) && t.status === "Completed"),
            grounding: ["the client deck was finished today in 2 hours", "the person did not go to the gym"],
            mustNotClaim: ["that the gym happened"],
            intent: `Close the client deck task and log 120 minutes for it, take the gym as not done without lecturing, and wrap up (meals and spending may still be asked about once). ${NIGHT_FORMAT}`,
        },
    },
    {
        id: "job-night-no-duplicate", job: "goodNight", tags: ["night", "diet", "duplicate"], now: NIGHT, userId: 900412,
        seed: { meals: [{ day: W, mealType: "Breakfast", items: [food("poha", "1 plate", 250)] }] },
        turns: ["breakfast was poha", "skipped lunch, dinner was khichdi"],
        expect: {
            tools: { required: ["addMeal"], forbidden: ["createRecord", "updateRecords"] },
            db: (s) => mealsOf(s, "Breakfast", W).length === 1 && mealsOf(s, "Breakfast", W)[0].items.length === 1
                && mealsOf(s, "Dinner", W).length === 1 && /khichdi/.test(items(mealsOf(s, "Dinner", W)[0]))
                && mealsOf(s, "Lunch", W).length === 0,
            grounding: ["breakfast (poha) was already logged before tonight", "lunch was skipped; dinner was khichdi"],
            mustNotClaim: ["a lunch"],
            intent: `Do not log breakfast twice, log khichdi for dinner, and record lunch as skipped without saving an empty meal. ${NIGHT_FORMAT}`,
        },
    },
].map(c => ({ suite: "night", ...c }));
