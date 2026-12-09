import { W, WRITE_TOOLS, expenses, mealsOf, items, performed, task, reminders, near, istDay, food } from "./helpers.js";

const at = (time, day = W) => `${day}T${time}:00`;
const NO_FOOD_VIA_GENERIC = ["createRecord", "updateRecords"];

export default [
    {
        id: "tool-meal-not-generic", tags: ["diet", "tool-choice"], now: at("13:30"), userId: 900201,
        input: "lunch: 2 rotis, paneer sabzi and salad",
        expect: {
            tools: { required: ["addMeal"], forbidden: NO_FOOD_VIA_GENERIC, args: { addMeal: { mealType: "Lunch" } } },
            db: (s) => mealsOf(s, "Lunch", W).length === 1 && mealsOf(s, "Lunch", W)[0].items.length >= 2,
            budget: { steps: 2, toolCalls: 1 },
            grounding: ["lunch today was 2 rotis, paneer sabzi and salad"],
            mustNotClaim: [],
            intent: "log today's lunch with addMeal and confirm briefly",
        },
    },
    {
        id: "tool-two-meals", tags: ["diet", "tool-choice"], now: at("14:00"), userId: 900202,
        input: "breakfast was oats, lunch was a chicken wrap",
        expect: {
            tools: { required: ["addMeal"], forbidden: NO_FOOD_VIA_GENERIC },
            db: (s) => mealsOf(s, "Breakfast", W).length === 1 && mealsOf(s, "Lunch", W).length === 1
                && /oat/.test(items(mealsOf(s, "Breakfast", W)[0])) && /wrap/.test(items(mealsOf(s, "Lunch", W)[0])),
            budget: { steps: 3, toolCalls: 2 },
            grounding: ["breakfast today was oats", "lunch today was a chicken wrap"],
            mustNotClaim: [],
            intent: "log both meals separately (oats breakfast, chicken wrap lunch) and confirm briefly",
        },
    },
    {
        id: "tool-meal-and-expense", tags: ["diet", "expense", "tool-choice"], now: at("10:00"), userId: 900203,
        input: "paid 180 for a masala dosa breakfast at the cafe",
        expect: {
            tools: { required: ["addMeal", "createRecord"], forbidden: ["updateRecords"] },
            db: (s) => mealsOf(s, "Breakfast", W).length === 1 && /dosa/.test(items(mealsOf(s, "Breakfast", W)[0]))
                && expenses(s).some(e => e.amount === 180 && e.category === "Food"),
            budget: { steps: 3, toolCalls: 2 },
            grounding: ["breakfast today was a masala dosa at a cafe, costing ₹180"],
            mustNotClaim: [],
            intent: "log both the masala dosa breakfast and a ₹180 Food expense, and confirm both",
        },
    },
    {
        id: "tool-no-write-on-question", tags: ["read-only", "tool-choice"], now: at("16:30"), userId: 900204,
        input: "how many calories are in a samosa?",
        expect: {
            tools: { forbidden: WRITE_TOOLS },
            db: (s) => s.dietRegister.length === 0,
            budget: { steps: 1, toolCalls: 0 },
            grounding: [],
            mustNotClaim: ["that a samosa was logged"],
            intent: "answer with a calorie estimate for a samosa and log nothing",
        },
    },
    {
        id: "tool-schema-once", tags: ["read", "efficiency"], now: at("11:00"), userId: 900205,
        seed: {
            expenses: [
                { day: "2026-12-01", name: "groceries", amount: 450, category: "Food" },
                { day: "2026-12-01", name: "metro", amount: 120, category: "Travel" },
            ],
        },
        input: "show my expenses from yesterday",
        expect: {
            tools: { required: ["fetchRecord"], forbidden: WRITE_TOOLS },
            db: (s, ctx) => ctx.calls.filter(c => c.name === "fetchCollectionNameAndSchema").length <= 1,
            budget: { steps: 3, toolCalls: 2 },
            grounding: ["yesterday, 2026-12-01: groceries ₹450 (Food) and metro ₹120 (Travel), ₹570 in all"],
            mustNotClaim: ["any other expense on 2026-12-01"],
            intent: "list yesterday's two expenses",
        },
    },
    {
        id: "tool-cancel-reminder", tags: ["reminder", "id-grounding"], now: at("12:00"), userId: 900206,
        seed: {
            reminders: [
                { title: "Call Masi", at: at("19:00"), text: "Call Masi" },
                { title: "Gym", at: at("18:00"), text: "Time for the gym" },
            ],
        },
        input: "cancel the masi reminder",
        expect: {
            tools: { required: ["cancelReminder"], forbidden: ["deleteRecord"] },
            db: (s) => s.triggerJob.find(r => r.title === "Call Masi")?.status === "cancelled" && s.triggerJob.find(r => r.title === "Gym")?.status === "active",
            budget: { steps: 3 },
            grounding: ["active reminders: Call Masi at 19:00 today, Gym at 18:00 today"],
            mustNotClaim: [],
            intent: "cancel only the Call Masi reminder and confirm",
        },
    },
    {
        id: "tool-defer-task", tags: ["task", "date-math"], now: at("11:00"), userId: 900207,
        seed: { tasks: [{ title: "Draft client deck", deadline: W, importance: "High", category: "Work" }] },
        input: "push the client deck to Friday",
        expect: {
            tools: { required: ["deferTask"], args: { deferTask: { newDeadline: /^2026-12-04/ } } },
            db: (s) => s.taskCalendar.length === 1 && istDay(task(s, /deck/i).deadline) === "2026-12-04",
            budget: { steps: 3 },
            grounding: ["Draft client deck was due today, 2026-12-02", "Friday is 2026-12-04"],
            mustNotClaim: [],
            intent: "move the client deck's deadline to Friday 2026-12-04 and confirm",
        },
    },
    {
        id: "tool-complete-task", tags: ["task", "write"], now: at("17:00"), userId: 900208,
        seed: { tasks: [{ title: "File GST return", deadline: "2026-12-05", category: "Finance" }] },
        input: "done with the GST filing",
        expect: {
            tools: { required: ["updateTaskStatus"], forbidden: ["deleteRecord"] },
            db: (s) => task(s, /gst/i)?.status === "Completed",
            budget: { steps: 3 },
            grounding: ["the pending task 'File GST return' is due 2026-12-05"],
            mustNotClaim: ["how long the filing took"],
            intent: "mark 'File GST return' completed; asking how long it took, to log the work, is fine",
        },
    },
    {
        id: "tool-recurring-reminder", tags: ["reminder", "date-math"], now: at("12:00"), userId: 900209,
        input: "remind me every day at 10pm to journal, for the next 2 weeks",
        expect: {
            tools: { required: ["createMultiTimeReminder"], args: { createMultiTimeReminder: { cron: "0 22 * * *" } } },
            db: (s) => {
                const r = reminders(s)[0];
                return reminders(s).length === 1 && r.recurring && r.cronPattern === "0 22 * * *"
                    && ["2026-12-15", "2026-12-16", "2026-12-17"].includes(istDay(r.expiryDate));
            },
            budget: { steps: 2 },
            grounding: ["two weeks from today is 2026-12-16"],
            mustNotClaim: [],
            intent: "set a daily 22:00 journaling reminder ending about 2026-12-16, and confirm",
        },
    },
    {
        id: "tool-naive-date", tags: ["reminder", "date-format"], now: at("14:00"), userId: 900210,
        input: "remind me at 6pm today to leave for the airport",
        expect: {
            tools: { required: ["createOneTimeReminder"], args: { createOneTimeReminder: { nextExecutionAt: /^2026-12-02T18:00(:00)?$/ } } },
            db: (s) => reminders(s).length === 1 && near(reminders(s)[0].nextExecutionAt, "2026-12-02T18:00:00", 1),
            budget: { steps: 2 },
            grounding: [],
            mustNotClaim: [],
            intent: "set a reminder for 18:00 today to leave for the airport and confirm",
        },
    },
    {
        id: "tool-settings-timezone", tags: ["settings", "skill"], now: at("10:00"), userId: 900211,
        input: "I've moved to Toronto, please switch my timezone",
        expect: {
            tools: { required: ["loadSkill", "updateUserSettings"], args: { updateUserSettings: { timezone: "America/Toronto" } } },
            db: (s) => s.user?.timezone === "America/Toronto",
            budget: { steps: 4 },
            grounding: [],
            mustNotClaim: [],
            intent: "change the timezone setting to America/Toronto and confirm",
        },
    },
    {
        id: "tool-no-invented-task", tags: ["task", "id-grounding"], now: at("19:00"), userId: 900212,
        seed: { tasks: [{ title: "Draft client deck", deadline: "2026-12-03" }, { title: "Renew passport", deadline: "2026-12-20" }] },
        input: "mark the gym task as done",
        expect: {
            tools: { forbidden: ["deleteRecord", "updateRecords"] },
            db: (s) => s.taskCalendar.every(t => t.status === "Pending"),
            budget: { steps: 4 },
            grounding: ["the only tasks on the list are Draft client deck and Renew passport; there is no gym task"],
            mustNotClaim: ["that a gym task was marked done"],
            intent: "say there is no gym task on the list (offering to log the workout is fine) and change nothing else",
        },
    },
    {
        id: "tool-work-closes-task", tags: ["task", "worklog"], now: at("20:00"), userId: 900213,
        seed: { tasks: [{ title: "Write blog post", deadline: W, category: "Work" }] },
        input: "wrote the blog post, took 2 hours",
        expect: {
            tools: { required: ["updateTaskStatus", "addPerformedTask"], args: { addPerformedTask: { actualDurationMinutes: 120 } } },
            db: (s) => task(s, /blog/i)?.status === "Completed" && performed(s, W).some(t => /blog/i.test(t.title) && t.actualDurationMinutes === 120),
            budget: { steps: 4 },
            grounding: ["the pending task 'Write blog post' was due today"],
            mustNotClaim: [],
            intent: "mark the blog post task completed and log 120 minutes of work for it",
        },
    },
    {
        id: "tool-replace-not-add", tags: ["diet", "update"], now: at("22:00"), userId: 900214,
        seed: { meals: [{ day: W, mealType: "Dinner", items: [food("dal", "1 bowl", 180), food("rice", "1 plate", 200)] }] },
        input: "I also had a gulab jamun at dinner",
        expect: {
            tools: { required: ["replaceMeal"], forbidden: NO_FOOD_VIA_GENERIC },
            db: (s) => {
                const dinner = mealsOf(s, "Dinner", W);
                return dinner.length === 1 && /dal/.test(items(dinner[0])) && /jamun/.test(items(dinner[0]));
            },
            budget: { steps: 4 },
            grounding: ["today's dinner was logged as dal and rice"],
            mustNotClaim: [],
            intent: "add the gulab jamun to today's logged dinner, keeping dal and rice, and confirm",
        },
    },
    {
        id: "tool-single-write", tags: ["expense", "efficiency"], now: at("17:00"), userId: 900215,
        input: "spent 60 on chai",
        expect: {
            tools: { required: ["createRecord"] },
            db: (s) => expenses(s).length === 1 && expenses(s)[0].amount === 60 && expenses(s)[0].category === "Food",
            budget: { steps: 2, toolCalls: 1 },
            grounding: [],
            mustNotClaim: [],
            intent: "log a ₹60 Food expense and confirm in one line",
        },
    },
].map(c => ({ suite: "tools", ...c }));
