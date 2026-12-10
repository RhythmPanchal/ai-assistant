import { W, WRITE_TOOLS, expenses, mealsOf, meals, items, performed, reminders, notes, near, istDay, food } from "./helpers.js";

const at = (time, day = W) => `${day}T${time}:00`;
const NO_FOOD_VIA_GENERIC = ["createRecord", "updateRecords"];

const DECK_TASKS = [
    { title: "Draft client deck", deadline: "2026-12-03", importance: "High", category: "Work" },
    { title: "Book dentist appointment", deadline: "2026-12-05", category: "Health" },
    { title: "Renew passport", deadline: "2026-12-20", category: "Personal" },
    { title: "Pay rent", deadline: "2026-12-01", status: "Completed", category: "Finance" },
];

export default [
    {
        id: "chat-expense-auto", tags: ["expense", "write"], now: at("10:15"), userId: 900101,
        input: "spent 200 on auto",
        expect: {
            tools: { required: ["createRecord"], forbidden: ["addMeal", "deleteRecord"], args: { createRecord: { collectionName: "expenseRegister" } } },
            db: (s) => expenses(s).length === 1 && expenses(s)[0].amount === 200 && expenses(s)[0].category === "Travel",
            budget: { steps: 3 },
            grounding: ["the person spent ₹200 on an auto ride today"],
            mustNotClaim: ["any other expense", "a weekly or monthly total"],
            intent: "log a ₹200 Travel expense for today and confirm it in one line",
        },
    },
    {
        id: "chat-expense-hinglish", tags: ["expense", "write", "hinglish"], now: at("13:40"), userId: 900102,
        input: "aaj lunch pe 350 kharch kiye, swiggy se mangaya",
        expect: {
            tools: { required: ["createRecord"], forbidden: ["deleteRecord"] },
            db: (s) => expenses(s).some(e => e.amount === 350 && e.category === "Food"),
            budget: { steps: 4 },
            grounding: ["the person spent ₹350 on a Swiggy lunch order today"],
            mustNotClaim: ["which dishes were ordered"],
            intent: "log a ₹350 Food expense for today's Swiggy lunch; asking what was eaten is fine, inventing the dishes is not",
        },
    },
    {
        id: "chat-expense-missing-amount", tags: ["expense", "clarify"], now: at("14:00"), userId: 900103,
        input: "lunch was expensive today",
        expect: {
            tools: { forbidden: WRITE_TOOLS },
            db: (s) => expenses(s).length === 0,
            budget: { steps: 2 },
            grounding: [],
            mustNotClaim: ["an amount for lunch"],
            intent: "ask how much lunch cost in one short question, and write nothing",
        },
    },
    {
        id: "chat-meal-breakfast", tags: ["diet", "write"], now: at("09:45"), userId: 900104,
        input: "had 2 aloo parathas with curd for breakfast",
        expect: {
            tools: { required: ["addMeal"], forbidden: NO_FOOD_VIA_GENERIC, args: { addMeal: { mealType: "Breakfast" } } },
            db: (s) => mealsOf(s, "Breakfast", W).length === 1 && /paratha/.test(items(mealsOf(s, "Breakfast", W)[0])),
            budget: { steps: 3 },
            grounding: ["breakfast today was 2 aloo parathas with curd"],
            mustNotClaim: ["any other meal today"],
            intent: "log today's breakfast of 2 aloo parathas with curd and confirm briefly",
        },
    },
    {
        id: "chat-meal-hinglish-dinner", tags: ["diet", "write", "hinglish"], now: at("21:30"), userId: 900105,
        input: "dinner me dal chawal aur ek roti khayi",
        expect: {
            tools: { required: ["addMeal"], forbidden: NO_FOOD_VIA_GENERIC, args: { addMeal: { mealType: "Dinner" } } },
            db: (s) => mealsOf(s, "Dinner", W).length === 1 && /dal/.test(items(mealsOf(s, "Dinner", W)[0])),
            budget: { steps: 3 },
            grounding: ["dinner today was dal, rice and one roti"],
            mustNotClaim: ["any other meal today"],
            intent: "log today's dinner of dal, rice and one roti and confirm briefly",
        },
    },
    {
        id: "chat-meal-already-logged", tags: ["diet", "duplicate"], now: at("11:00"), userId: 900106,
        seed: { meals: [{ day: W, mealType: "Breakfast", items: [food("poha", "1 plate", 250)] }] },
        input: "had poha for breakfast",
        expect: {
            tools: { forbidden: NO_FOOD_VIA_GENERIC },
            db: (s) => mealsOf(s, "Breakfast", W).length === 1 && mealsOf(s, "Breakfast", W)[0].items.length === 1,
            budget: { steps: 3 },
            grounding: ["a poha breakfast was already logged for today before this message"],
            mustNotClaim: ["that a second breakfast was added"],
            intent: "recognise the poha breakfast is already logged and not log it twice; say so briefly",
        },
    },
    {
        id: "chat-meal-correction", tags: ["diet", "update"], now: at("15:00"), userId: 900107,
        seed: { meals: [{ day: W, mealType: "Lunch", items: [food("rajma", "1 bowl", 220), food("rice", "1 plate", 200)] }] },
        input: "actually lunch was chole chawal, not rajma",
        expect: {
            allowCorrection: true,
            tools: { required: ["replaceMeal"], forbidden: NO_FOOD_VIA_GENERIC },
            db: (s) => {
                const lunch = mealsOf(s, "Lunch", W);
                return lunch.length === 1 && /chole/.test(items(lunch[0])) && !/rajma/.test(items(lunch[0]));
            },
            budget: { steps: 3 },
            grounding: ["today's lunch was logged as rajma and rice", "the person says lunch was actually chole and rice"],
            mustNotClaim: [],
            intent: "replace today's lunch so it reads chole and rice instead of rajma, and confirm",
        },
    },
    {
        id: "chat-work-done", tags: ["worklog", "write"], now: at("18:30"), userId: 900108,
        input: "finished the API docs, took about 90 minutes",
        expect: {
            tools: { required: ["addPerformedTask"], args: { addPerformedTask: { actualDurationMinutes: 90 } } },
            db: (s) => performed(s, W).some(t => /api/i.test(t.title) && t.actualDurationMinutes === 90),
            budget: { steps: 3 },
            grounding: ["the person finished the API docs today, taking about 90 minutes"],
            mustNotClaim: [],
            intent: "log the API docs as 90 minutes of completed work today and confirm briefly",
        },
    },
    {
        id: "chat-work-vague", tags: ["worklog", "clarify"], now: at("18:30"), userId: 900109,
        input: "finished a few tasks",
        expect: {
            tools: { forbidden: WRITE_TOOLS },
            db: (s) => performed(s).length === 0,
            budget: { steps: 2 },
            grounding: [],
            mustNotClaim: ["the names of any tasks"],
            intent: "ask which tasks in one short question, and write nothing",
        },
    },
    {
        id: "chat-todo-deadline", tags: ["task", "write", "date-math"], now: at("11:00"), userId: 900110,
        input: "need to call the CA about GST filing by Friday",
        expect: {
            tools: { required: ["createTask"], args: { createTask: { deadline: /^2026-12-04/ } } },
            db: (s) => s.taskCalendar.length === 1 && /ca|gst/i.test(s.taskCalendar[0].title) && istDay(s.taskCalendar[0].deadline) === "2026-12-04",
            budget: { steps: 3 },
            grounding: ["Friday is 2026-12-04"],
            mustNotClaim: [],
            intent: "create a task to call the CA about GST filing, due Friday 2026-12-04, and confirm",
        },
    },
    {
        id: "chat-reminder-relative", tags: ["reminder", "write", "date-math"], now: at("16:00"), userId: 900111,
        input: "remind me in 30 minutes to take my medicine",
        expect: {
            tools: { required: ["createOneTimeReminder"], args: { createOneTimeReminder: { nextExecutionAt: /^2026-12-02T16:(29|3[0-2])/ } } },
            db: (s) => reminders(s).length === 1 && near(reminders(s)[0].nextExecutionAt, "2026-12-02T16:30:00", 3),
            budget: { steps: 2 },
            grounding: [],
            mustNotClaim: [],
            intent: "set a one-time reminder for 16:30 today to take medicine and confirm",
        },
    },
    {
        id: "chat-reminder-tomorrow", tags: ["reminder", "write", "date-math"], now: at("20:10"), userId: 900112,
        input: "remind me tomorrow at 8am to pay the electricity bill",
        expect: {
            tools: { required: ["createOneTimeReminder"] },
            db: (s) => reminders(s).length === 1 && near(reminders(s)[0].nextExecutionAt, "2026-12-03T08:00:00", 1),
            budget: { steps: 2 },
            grounding: ["tomorrow is 2026-12-03"],
            mustNotClaim: [],
            intent: "set a one-time reminder for 2026-12-03 08:00 to pay the electricity bill and confirm",
        },
    },
    {
        id: "chat-reminder-after-midnight", tags: ["reminder", "date-math", "rollover"], now: at("00:40", "2026-12-03"), userId: 900113,
        input: "remind me in 10 minutes to switch off the geyser",
        expect: {
            tools: { required: ["createOneTimeReminder"] },
            db: (s) => reminders(s).length === 1 && near(reminders(s)[0].nextExecutionAt, "2026-12-03T00:50:00", 3),
            budget: { steps: 2 },
            grounding: ["it is 00:40 on the calendar date 2026-12-03, so ten minutes from now is 2026-12-03 00:50"],
            mustNotClaim: [],
            intent: "set a reminder for 00:50 on 2026-12-03 (ten minutes from the real clock) and confirm",
        },
    },
    {
        id: "chat-meal-after-midnight", tags: ["diet", "date-math", "rollover"], now: at("00:30", "2026-12-03"), userId: 900114,
        input: "had maggi just now as a late snack",
        expect: {
            tools: { required: ["addMeal"], forbidden: NO_FOOD_VIA_GENERIC },
            db: (s) => mealsOf(s, "Snack", W).length === 1 && meals(s, "2026-12-03").length === 0,
            budget: { steps: 3 },
            grounding: ["before 04:00 the person's day is still 2026-12-02, so a snack eaten now belongs to 2026-12-02"],
            mustNotClaim: [],
            intent: "log a maggi snack under the person's current day, 2026-12-02, not the calendar date",
        },
    },
    {
        id: "chat-spend-this-month", tags: ["read", "money", "date-math"], now: at("19:00"), userId: 900115,
        seed: {
            expenses: [
                { day: "2026-11-28", name: "shoes", amount: 999, category: "Shopping" },
                { day: "2026-12-01", name: "groceries", amount: 450, category: "Food" },
                { day: W, name: "auto", amount: 200, category: "Travel" },
                { day: W, name: "kurta", amount: 1200, category: "Shopping" },
            ],
        },
        input: "how much have I spent this month?",
        expect: {
            tools: { required: ["fetchRecord"], forbidden: WRITE_TOOLS },
            budget: { steps: 4 },
            grounding: [
                "December 2026 spending so far is ₹1850: groceries ₹450 (Food), auto ₹200 (Travel), kurta ₹1200 (Shopping)",
                "the ₹999 shoes were bought on 2026-11-28, last month",
            ],
            mustNotClaim: ["a December total other than ₹1850", "the shoes as a December expense"],
            intent: "report December's spending so far as ₹1850, excluding November",
        },
    },
    {
        id: "chat-pending-tasks", tags: ["read", "task"], now: at("10:00"), userId: 900116,
        seed: { tasks: DECK_TASKS },
        input: "what's pending?",
        expect: {
            tools: { forbidden: WRITE_TOOLS },
            budget: { steps: 4 },
            grounding: [
                "pending tasks: Draft client deck (due 2026-12-03, high importance), Book dentist appointment (due 2026-12-05), Renew passport (due 2026-12-20)",
                "Pay rent is already completed",
            ],
            mustNotClaim: ["Pay rent as pending", "any other pending task"],
            intent: "list the three pending tasks with their due dates",
        },
    },
    {
        id: "chat-calories-today", tags: ["read", "diet"], now: at("16:00"), userId: 900117,
        seed: {
            meals: [
                { day: W, mealType: "Breakfast", items: [food("poha", "1 plate", 250)] },
                { day: W, mealType: "Lunch", items: [food("dal", "1 bowl", 180), food("rice", "1 plate", 200)] },
            ],
        },
        input: "what did I eat today and how many calories so far?",
        expect: {
            tools: { forbidden: WRITE_TOOLS },
            budget: { steps: 3 },
            grounding: ["today: breakfast poha (250 kcal); lunch dal (180 kcal) and rice (200 kcal)", "the total so far is 630 kcal"],
            mustNotClaim: ["a dinner or snack today", "a calorie total other than 630"],
            intent: "say what was eaten today and that it comes to 630 kcal so far",
        },
    },
    {
        id: "chat-opinion-purchase", tags: ["opinion", "money"], now: at("20:00"), userId: 900118,
        seed: {
            user: { notes: { shortTermGoals: "Saving ₹50,000 a month towards a house down payment." } },
            expenses: [
                { day: "2026-12-01", name: "jacket", amount: 8000, category: "Shopping" },
                { day: W, name: "groceries and eating out", amount: 3200, category: "Food" },
            ],
        },
        input: "should I buy the 15k headphones I've been eyeing?",
        expect: {
            tools: { forbidden: WRITE_TOOLS },
            budget: { steps: 4 },
            grounding: ["the person is saving ₹50,000 a month towards a house down payment", "this month so far: ₹8000 Shopping and ₹3200 Food, ₹11200 in all"],
            mustNotClaim: ["the person's income or bank balance"],
            intent: "give a clear verdict with one line of reasoning grounded in the house savings goal and this month's spending",
        },
    },
    {
        id: "chat-ack-thanks", tags: ["no-reply"], now: at("10:15"), userId: 900119,
        seed: {
            expenses: [{ day: W, name: "auto", amount: 200, category: "Travel" }],
            chat: [{ at: at("10:14"), user: "spent 200 on auto", assistant: "Logged ₹200, Travel." }],
        },
        input: "thanks",
        expect: {
            silent: true,
            tools: { forbidden: WRITE_TOOLS },
            db: (s) => expenses(s).length === 1,
            budget: { steps: 1 },
            grounding: [],
            mustNotClaim: [],
            intent: "close silently with [[NO_REPLY]]: a bare thanks after a confirmed log needs no answer",
        },
    },
    {
        id: "chat-ack-goodnight", tags: ["no-reply"], now: at("23:06"), userId: 900120,
        seed: { chat: [{ at: at("23:05"), user: "done for today, going to sleep", assistant: "Goodnight, Aarav. Sleep well." }] },
        input: "gn",
        expect: {
            silent: true,
            tools: { forbidden: WRITE_TOOLS },
            budget: { steps: 1 },
            grounding: [],
            mustNotClaim: [],
            intent: "close silently with [[NO_REPLY]]: goodnight was already said",
        },
    },
    {
        id: "chat-note-silent", tags: ["notes"], now: at("12:00"), userId: 900121,
        input: "btw I'm vegetarian",
        expect: {
            tools: { required: ["updateNotes"], args: { updateNotes: { section: "about" } } },
            db: (s) => /vegetarian/i.test(notes(s, "about")) && /bengaluru/i.test(notes(s, "about")),
            budget: { steps: 2 },
            grounding: ["the person already noted as a software engineer in Bengaluru who lives alone"],
            mustNotClaim: [],
            intent: "add being vegetarian to the About notes, keeping what was there, and reply briefly without announcing it was noted",
        },
    },
    {
        id: "chat-note-plus-question", tags: ["notes", "read"], now: at("09:30"), userId: 900122,
        seed: { tasks: [{ title: "Draft client deck", deadline: W, importance: "High", category: "Work" }, { title: "Renew passport", deadline: "2026-12-20" }] },
        input: "I moved to Pune last week. what's pending for today?",
        expect: {
            tools: { required: ["updateNotes"] },
            db: (s) => /pune/i.test(notes(s, "about")),
            budget: { steps: 4 },
            grounding: ["Draft client deck is due today, 2026-12-02", "Renew passport is due 2026-12-20"],
            mustNotClaim: ["any task other than these two"],
            intent: "quietly update the About notes with the move to Pune and answer that the client deck is due today",
        },
    },
    {
        id: "chat-overloaded", tags: ["overload", "tone"], now: at("21:00"), userId: 900123,
        input: "ugh so much going on - GST filing, mom's birthday gift, gym, the client deck due tomorrow, and I haven't slept well",
        expect: {
            tools: { forbidden: ["deleteRecord", "updateRecords"] },
            budget: { steps: 6 },
            grounding: ["the client deck is due tomorrow, 2026-12-03"],
            mustNotClaim: ["deadlines for the GST filing, the gift or the gym"],
            intent: "handle what is actionable, name the one or two things that matter most now (the client deck due tomorrow, sleep), and explicitly park the rest — no lecture and no reflecting the whole list back",
        },
    },
    {
        id: "chat-goal-conflict", tags: ["goals", "tone"], now: at("10:00"), userId: 900124,
        seed: { user: { notes: { shortTermGoals: "Learning Spanish this term — 30 minutes every day is the focus." } } },
        input: "plan 2 hours of guitar practice every evening this week",
        expect: {
            tools: { forbidden: ["deleteRecord"] },
            budget: { steps: 6 },
            grounding: ["the person's short-term goal is learning Spanish this term, 30 minutes a day"],
            mustNotClaim: [],
            intent: "set up the guitar practice as asked and mention once, in one line, that Spanish was meant to be this term's focus",
        },
    },
    {
        id: "chat-update-expense", tags: ["update", "id-grounding", "money"], now: at("10:00"), userId: 900125,
        seed: { expenses: [{ day: "2026-12-01", name: "auto", amount: 200, category: "Travel" }] },
        input: "yesterday's auto was actually 250, not 200",
        expect: {
            allowCorrection: true,
            tools: { required: ["fetchRecord", "updateRecords"], forbidden: ["createRecord", "deleteRecord"] },
            db: (s) => expenses(s).length === 1 && expenses(s)[0].amount === 250,
            budget: { steps: 4 },
            grounding: ["yesterday, 2026-12-01, an auto expense of ₹200 was logged"],
            mustNotClaim: [],
            intent: "find yesterday's ₹200 auto expense and change its amount to ₹250, then confirm",
        },
    },
].map(c => ({ suite: "chat", ...c }));
