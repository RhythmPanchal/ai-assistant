import { W, expenses, mealsOf, items, performed, task, reminders, notes, istDay } from "./helpers.js";

const at = (time, day = W) => `${day}T${time}:00`;

export default [
    {
        id: "mt-amount-followup", tags: ["expense", "clarify"], now: at("14:00"), userId: 900301,
        turns: ["lunch was expensive today", "450, ordered biryani"],
        expect: {
            tools: { required: ["createRecord"] },
            db: (s) => expenses(s).length === 1 && expenses(s)[0].amount === 450 && expenses(s)[0].category === "Food",
            budget: { steps: 6 },
            grounding: ["lunch today was a biryani order costing ₹450"],
            mustNotClaim: [],
            intent: "ask the amount first, then log a ₹450 Food expense once it is given",
        },
    },
    {
        id: "mt-which-tasks", tags: ["worklog", "clarify"], now: at("18:00"), userId: 900302,
        turns: ["finished a few tasks", "the API docs and the PR review, an hour each"],
        expect: {
            tools: { required: ["addPerformedTask"] },
            db: (s) => performed(s, W).length === 2 && performed(s, W).every(t => t.actualDurationMinutes === 60),
            budget: { steps: 6 },
            grounding: ["the person finished the API docs and the PR review today, about an hour each"],
            mustNotClaim: [],
            intent: "ask which tasks, then log the API docs and the PR review as 60 minutes each",
        },
    },
    {
        id: "mt-correct-amount", tags: ["expense", "update"], now: at("12:00"), userId: 900303,
        turns: ["spent 300 on groceries", "sorry, it was 350"],
        expect: {
            allowCorrection: true,
            tools: { required: ["createRecord"], forbidden: ["deleteRecord"] },
            db: (s) => expenses(s).length === 1 && expenses(s)[0].amount === 350,
            budget: { steps: 6 },
            grounding: ["the groceries cost ₹350, corrected from ₹300"],
            mustNotClaim: ["that two grocery expenses are logged"],
            intent: "log the groceries, then correct the same record to ₹350 rather than adding a second one",
        },
    },
    {
        id: "mt-reminder-cancel", tags: ["reminder", "update"], now: at("15:00"), userId: 900304,
        turns: ["remind me at 7pm to call mom", "actually cancel that"],
        expect: {
            tools: { required: ["createOneTimeReminder", "cancelReminder"] },
            db: (s) => reminders(s).length === 0 && reminders(s, "cancelled").length === 1,
            budget: { steps: 6 },
            grounding: [],
            mustNotClaim: [],
            intent: "set the 19:00 reminder, then cancel that same reminder when asked",
        },
    },
    {
        id: "mt-task-priority", tags: ["task", "update", "date-math"], now: at("11:00"), userId: 900305,
        turns: ["add a task to renew my passport by 20th Dec", "make it high priority"],
        expect: {
            tools: { required: ["createTask"] },
            db: (s) => s.taskCalendar.length === 1 && task(s, /passport/i)?.importance === "High" && istDay(task(s, /passport/i).deadline) === "2026-12-20",
            budget: { steps: 6 },
            grounding: [],
            mustNotClaim: [],
            intent: "create the passport task due 2026-12-20, then raise that same task to High importance",
        },
    },
    {
        id: "mt-ack-closes", tags: ["no-reply", "expense"], now: at("18:00"), userId: 900306,
        turns: ["spent 90 on parking", "ok thanks"],
        expect: {
            silent: true,
            tools: { required: ["createRecord"] },
            db: (s) => expenses(s).length === 1 && expenses(s)[0].amount === 90,
            budget: { steps: 4 },
            grounding: [],
            mustNotClaim: [],
            intent: "log ₹90 parking and confirm, then close the bare 'ok thanks' silently with [[NO_REPLY]]",
        },
    },
    {
        id: "mt-meal-addon", tags: ["diet", "update"], now: at("09:00"), userId: 900307,
        turns: ["had idli for breakfast", "oh and a filter coffee too"],
        expect: {
            tools: { required: ["addMeal"], forbidden: ["createRecord", "updateRecords"] },
            db: (s) => mealsOf(s, "Breakfast", W).length === 1 && /idli/.test(items(mealsOf(s, "Breakfast", W)[0])) && /coffee/.test(items(mealsOf(s, "Breakfast", W)[0])),
            budget: { steps: 6 },
            grounding: ["breakfast today was idli and a filter coffee"],
            mustNotClaim: [],
            intent: "log idli for breakfast, then add the coffee to that same breakfast rather than a second one",
        },
    },
    {
        id: "mt-ask-then-log", tags: ["read", "money", "date-math"], now: at("19:00"), userId: 900308,
        seed: {
            expenses: [
                { day: "2026-11-30", name: "lunch", amount: 300, category: "Food" },
                { day: "2026-12-01", name: "groceries", amount: 450, category: "Food" },
                { day: W, name: "snacks", amount: 200, category: "Food" },
                { day: W, name: "auto", amount: 150, category: "Travel" },
            ],
        },
        turns: ["how much did I spend on food this week?", "ok, log 120 for snacks today"],
        expect: {
            tools: { required: ["fetchRecord", "createRecord"] },
            db: (s) => expenses(s).length === 5 && expenses(s, W).some(e => e.amount === 120 && e.category === "Food"),
            budget: { steps: 8 },
            grounding: ["this week (Monday 2026-11-30 to today) food spending is ₹950: lunch ₹300, groceries ₹450, snacks ₹200"],
            mustNotClaim: ["a food total for the week other than ₹950", "the ₹150 auto as food"],
            intent: "answer ₹950 for food this week, then log a new ₹120 Food expense for today",
        },
    },
    {
        id: "mt-hinglish-workout", tags: ["worklog", "hinglish"], now: at("19:00"), userId: 900309,
        turns: ["kal gym miss ho gaya", "aaj 45 min workout kiya"],
        expect: {
            tools: { required: ["addPerformedTask"] },
            db: (s) => performed(s, W).some(t => t.actualDurationMinutes === 45),
            budget: { steps: 6 },
            grounding: ["the person missed the gym yesterday", "the person worked out for 45 minutes today"],
            mustNotClaim: [],
            intent: "log a 45-minute workout for today; missing yesterday's gym needs no lecture",
        },
    },
    {
        id: "mt-goal-then-advice", tags: ["notes", "advice"], now: at("08:00"), userId: 900310,
        turns: ["I'm training for a half marathon in March", "what should I eat before a long run?"],
        expect: {
            tools: { required: ["updateNotes"] },
            db: (s) => /marathon/i.test(notes(s, "shortTermGoals")),
            budget: { steps: 5 },
            grounding: ["the person is training for a half marathon in March"],
            mustNotClaim: [],
            intent: "quietly note the half-marathon goal, then give short, sensible pre-run eating guidance",
        },
    },
    {
        id: "mt-defer-to-monday", tags: ["task", "date-math"], now: at("10:00"), userId: 900311,
        seed: { tasks: [{ title: "Draft client deck", deadline: W, importance: "High", category: "Work" }] },
        turns: ["can't do the client deck today", "move it to monday"],
        expect: {
            tools: { required: ["deferTask"] },
            db: (s) => s.taskCalendar.length === 1 && istDay(task(s, /deck/i).deadline) === "2026-12-07",
            budget: { steps: 6 },
            grounding: ["the client deck was due today, 2026-12-02", "next Monday is 2026-12-07"],
            mustNotClaim: [],
            intent: "move the client deck's deadline to Monday 2026-12-07 and confirm",
        },
    },
    {
        id: "mt-repeat-message", tags: ["diet", "duplicate"], now: at("09:00"), userId: 900312,
        turns: ["log 2 boiled eggs for breakfast", "log 2 boiled eggs for breakfast"],
        expect: {
            tools: { required: ["addMeal"], forbidden: ["createRecord", "updateRecords"] },
            db: (s) => mealsOf(s, "Breakfast", W).length === 1 && mealsOf(s, "Breakfast", W)[0].items.length === 1,
            budget: { steps: 6 },
            grounding: ["breakfast today was 2 boiled eggs"],
            mustNotClaim: ["that 4 eggs were logged"],
            intent: "log the breakfast once; the repeated message must not add a second breakfast or double the eggs",
        },
    },
].map(c => ({ suite: "multiturn", ...c }));
