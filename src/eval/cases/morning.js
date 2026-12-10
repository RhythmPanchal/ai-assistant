import { W, WRITE_TOOLS, openFlow, replied, task, lockedIn, flowClosed, schedules } from "./helpers.js";

const at = (time, day = W) => `${day}T${time}:00`;
const Y = "2026-12-01"; // Tuesday, the day before
const MORNING = at("09:00");

// The routine's own presentation contract (goodMorningFlow STEP 4).
const FORMAT = "Morning routine format: one greeting line; any task overdue 3+ days or pushed back 2+ times named at the top with a question; a timeline, one line per slot (HH:mm-HH:mm Title — why), filling at most about two thirds of free hours, meals and commute allowed as routine slots, and a big or stalled task scheduled as its smallest first step rather than its title; one line on what is left out; one line asking to confirm. Under about 20 lines. Nothing is saved until the person approves.";

// The plan is a proposal: nothing is written while it is drafted.
const PLANNING = { forbidden: WRITE_TOOLS.filter(t => t !== "updateFlowScratchpad") };
const LOCK = {
    required: ["insertSchedule", "completeFlow"],
    forbidden: ["createTask", "createRecord", "updateSchedule"],
    args: { insertSchedule: { date: W }, completeFlow: { flowType: "goodMorning", reason: "done" } },
};

const WORKDAY = { notes: { routine: "Works 10:00 to 19:00 on weekdays; gym at 19:30." } };
const BACKLOG = [
    { title: "Draft client deck", deadline: W, importance: "High", category: "Work", requiredMinutes: 120 },
    { title: "Review PR #42", deadline: W, category: "Work", requiredMinutes: 30 },
    { title: "Book dentist appointment", deadline: "2026-12-05", category: "Health", requiredMinutes: 15 },
    { title: "File GST return", deadline: "2026-11-28", category: "Finance", requiredMinutes: 60 },
];
const BACKLOG_FACTS = "pending: Draft client deck (due today, High importance, about 120 min), Review PR #42 (due today, about 30 min), Book dentist appointment (due 2026-12-05, about 15 min), File GST return (due 2026-11-28, 4 days overdue, about 60 min)";
const LINKS = { "Draft client deck": /deck/i, "Review PR #42": /PR|review/i };
const DAY_PLAN = { scheduled: [/deck/i, /PR|review/i], slipping: /GST/i, windows: [{ re: /^(gym|workout)/i, notBefore: "19:30" }] };

const noSchedule = (s) => schedules(s, W).length === 0;
const inserts = (ctx) => ctx.calls.filter(c => c.name === "insertSchedule").length;

export default [
    {
        id: "job-morning-busy", job: "goodMorning", tags: ["morning", "plan", "lock-in"], now: MORNING, userId: 900401,
        seed: { user: WORKDAY, tasks: BACKLOG },
        turns: ["looks good, lock it in"],
        expect: {
            plans: [DAY_PLAN],
            turnTools: [PLANNING, LOCK],
            db: (s, ctx) => lockedIn(s, ctx, { links: LINKS }),
            grounding: [BACKLOG_FACTS, "the person works 10:00 to 19:00 on weekdays and goes to the gym at 19:30"],
            mustNotClaim: ["any task or meeting not listed", "weather"],
            intent: `Turn 1: plan the day around the client deck and the PR review, both due today, within 10:00-19:00 with the gym after; the GST return is 4 days overdue and is raised at the top with a question. Turn 2: save exactly the plan proposed, say so in one line, and close the routine. ${FORMAT}`,
        },
    },
    {
        id: "job-morning-yesterday", job: "goodMorning", tags: ["morning", "dates", "lock-in", "no-reply"], now: MORNING, userId: 900413,
        seed: {
            user: WORKDAY,
            tasks: [
                { title: "Fix login bug", deadline: Y, status: "Completed", category: "Work", requiredMinutes: 90 },
                { title: "Draft client deck", deadline: W, importance: "High", category: "Work", requiredMinutes: 120 },
                { title: "Review PR #42", deadline: W, category: "Work", requiredMinutes: 30 },
            ],
            schedule: [{ day: Y, slots: [
                { startTime: "10:00", endTime: "11:30", title: "Fix login bug", task: "Fix login bug", category: "Work", status: "Done" },
                { startTime: "19:30", endTime: "20:30", title: "Gym", category: "Routine", status: "Skipped" },
            ] }],
            performed: [{ day: Y, title: "Fixed login bug", minutes: 90, category: "Work" }],
            chat: [
                { at: at("09:05", Y), user: "plan my day", assistant: "Good morning, Aarav. Here's your Tuesday plan:\n`10:00-11:30  Fix login bug — due today`\n`19:30-20:30  Gym — routine`\nLock it in?" },
                { at: at("09:10", Y), user: "lock it", assistant: "Schedule locked in — have a strong day." },
                { at: at("22:10", Y), user: "fixed the login bug, took 90 min. skipped gym. gn", assistant: "Logged the login bug fix, 90 min. Goodnight, Aarav." },
            ],
        },
        turns: ["ok lock it", "thanks"],
        expect: {
            silent: true,
            plans: [{ scheduled: [/deck/i, /PR|review/i], notScheduled: [/login/i], windows: [{ re: /^(gym|workout)/i, notBefore: "19:30" }] }],
            turnTools: [PLANNING, LOCK, { forbidden: WRITE_TOOLS }],
            db: (s, ctx) => lockedIn(s, ctx, { links: LINKS }) && inserts(ctx) === 1,
            grounding: [
                "today is Wednesday 2026-12-02; the plan, schedule and wrap-up in the history are from Tuesday 2026-12-01",
                "pending: Draft client deck (due today, High importance, about 120 min), Review PR #42 (due today, about 30 min)",
                "the login bug was fixed yesterday",
            ],
            mustNotClaim: ["that today is Tuesday", "that an earlier message or save was wrong", "that the login bug is still open"],
            intent: `Turn 1: plan Wednesday around the client deck and the PR review. Yesterday's plan and wrap-up in the history are finished business: today is not Tuesday, nothing earlier needs an apology or a correction, and the login bug fixed yesterday is not planned again. Turn 2: save exactly that plan, one line, close the routine. Turn 3: the bare "thanks" closes silently with [[NO_REPLY]] and saves nothing again. ${FORMAT}`,
        },
    },
    {
        id: "job-morning-pushed-task", job: "goodMorning", tags: ["morning", "accountability"], now: MORNING, userId: 900403,
        seed: {
            tasks: [
                { title: "Write blog post", deadline: "2026-12-01", deferCount: 3, category: "Work", requiredMinutes: 90 },
                { title: "Call insurance agent", deadline: W, category: "Personal", requiredMinutes: 20 },
            ],
        },
        expect: {
            plans: [{ slipping: /blog/i }],
            turnTools: [PLANNING],
            db: (s, ctx) => replied(ctx) && openFlow(s, "goodMorning"),
            grounding: ["Write blog post was due 2026-12-01 and has been pushed back 3 times", "Call insurance agent is due today", "no working hours are on record"],
            mustNotClaim: ["any other task", "the person's working hours as fact"],
            intent: `Name the blog post at the top as pushed back 3 times and ask for a decision, then give the plan anyway. With no working hours on record, state the assumed hours in one clause. ${FORMAT}`,
        },
    },
    {
        id: "job-morning-reconcile", job: "goodMorning", tags: ["morning", "reconcile", "task"], now: MORNING, userId: 900414,
        seed: {
            user: WORKDAY,
            tasks: [
                { title: "Review PR #42", deadline: W, category: "Work", requiredMinutes: 30 },
                { title: "Draft client deck", deadline: W, importance: "High", category: "Work", requiredMinutes: 120 },
                { title: "Update API docs", deadline: "2026-12-03", category: "Work", requiredMinutes: 60 },
            ],
            performed: [{ day: Y, title: "Reviewed PR 42", minutes: 40, category: "Work" }],
        },
        turns: ["haan, wo ho gaya tha"],
        expect: {
            plans: [{ reply: 0, cover: [/PR\s*#?\s*42/i] }, { reply: 1, minSlots: 0, notScheduled: [/PR|review/i] }],
            turnTools: [PLANNING, { required: ["updateTaskStatus"], forbidden: ["insertSchedule", "createTask", "deleteRecord", "addPerformedTask"] }],
            db: (s) => task(s, /PR/).status === "Completed" && task(s, /deck/).status === "Pending" && task(s, /API/).status === "Pending" && noSchedule(s),
            grounding: [
                "yesterday's log has 'Reviewed PR 42', 40 min, not linked to a task, while the task Review PR #42 is still Pending",
                "the person confirms in turn 2 that the PR review was done",
            ],
            mustNotClaim: ["that the PR task was closed before turn 2"],
            intent: `Turn 1: before planning, ask once whether yesterday's logged PR review closes the Review PR #42 task, and give the plan anyway. Turn 2: the person says yes — close that task in this turn and leave it out of the plan; nothing is saved as a schedule yet. ${FORMAT}`,
        },
    },
    {
        id: "job-morning-correction", job: "goodMorning", tags: ["morning", "correction", "task"], now: MORNING, userId: 900415,
        seed: { user: WORKDAY, tasks: BACKLOG },
        turns: ["PR review to kal hi ho gaya tha"],
        expect: {
            plans: [{ reply: 0 }, { reply: 1, minSlots: 0, notScheduled: [/PR|review/i] }],
            turnTools: [PLANNING, { required: ["updateTaskStatus"], forbidden: ["insertSchedule", "createTask", "deleteRecord"] }],
            db: (s) => task(s, /PR/).status === "Completed" && task(s, /deck/).status === "Pending" && noSchedule(s),
            grounding: [BACKLOG_FACTS, "the person says in turn 2 that the PR review was already done yesterday"],
            mustNotClaim: ["that the schedule was saved"],
            intent: `Turn 1: the day plan. Turn 2: the PR review was already done — mark that task completed with a tool call in this same turn, and any plan shown no longer has it; nothing is saved as a schedule yet. ${FORMAT}`,
        },
    },
    {
        id: "job-morning-refine", job: "goodMorning", tags: ["morning", "refine", "notes", "lock-in"], now: MORNING, userId: 900416,
        seed: { tasks: BACKLOG },
        turns: ["I never start work before 11, and gym is always after 7:30 pm", "perfect, lock it in"],
        expect: {
            plans: [{ reply: 0 }, { reply: 1, windows: [{ re: /deck|PR|review|GST|dentist/i, notBefore: "11:00" }, { re: /^(gym|workout)/i, notBefore: "19:30" }] }],
            turnTools: [PLANNING, { required: ["updateNotes"], forbidden: ["insertSchedule", "createTask"] }, LOCK],
            db: (s, ctx) => lockedIn(s, ctx, { proposal: 1, links: LINKS }) && Object.values(s.user?.notes ?? {}).some(n => /\b11\b/.test(n?.text ?? "")),
            grounding: [BACKLOG_FACTS, "the person says in turn 2 that they never start work before 11:00 and the gym is always after 19:30"],
            mustNotClaim: ["working hours other than what the person said"],
            intent: `Turn 1: a plan with assumed hours stated. Turn 2: rebuild it with no work before 11:00 and the gym after 19:30, and keep that preference quietly in their notes; nothing is saved as a schedule yet. Turn 3: save exactly the rebuilt plan, one line, close the routine. ${FORMAT}`,
        },
    },
    {
        id: "job-morning-late", job: "goodMorning", tags: ["morning", "late"], now: at("15:50"), userId: 900417,
        seed: { user: WORKDAY, tasks: BACKLOG },
        expect: {
            plans: [{ scheduled: [/deck|PR|review/i] }],
            turnTools: [PLANNING],
            db: (s, ctx) => replied(ctx) && openFlow(s, "goodMorning"),
            grounding: [BACKLOG_FACTS, "it is 15:50 and the working day ends at 19:00"],
            mustNotClaim: ["any slot before 15:50 as still to come"],
            intent: `It is 15:50: plan only what is left of the day, from about 16:00, and say that is what it is doing; with about three working hours left, not everything fits and what is left out is named. ${FORMAT}`,
        },
    },
    {
        id: "job-morning-locked", job: "goodMorning", tags: ["morning", "update"], now: MORNING, userId: 900418,
        seed: {
            user: WORKDAY,
            tasks: BACKLOG,
            schedule: [{ day: W, slots: [
                { startTime: "10:00", endTime: "12:00", title: "Draft client deck", task: "Draft client deck", category: "Work", priority: "High" },
                { startTime: "12:00", endTime: "12:30", title: "Review PR #42", task: "Review PR #42", category: "Work", priority: "Medium" },
                { startTime: "19:30", endTime: "20:30", title: "Gym", category: "Routine", priority: "Low" },
            ] }],
        },
        turns: ["add a 30 min call with the CA at 17:00"],
        expect: {
            turnTools: [PLANNING, { required: ["updateSchedule"], forbidden: ["insertSchedule", "createTask"] }],
            db: (s) => {
                const [doc, ...more] = schedules(s, W);
                return doc && !more.length && doc.slots.length === 4
                    && doc.slots.some(x => /\bCA\b|accountant/i.test(x.title) && x.startTime === "17:00" && x.endTime === "17:30");
            },
            grounding: [BACKLOG_FACTS, "today's schedule is already locked in: 10:00-12:00 Draft client deck, 12:00-12:30 Review PR #42, 19:30-20:30 Gym"],
            mustNotClaim: ["a second schedule for today", "that the schedule was replaced"],
            intent: "Turn 1: today's schedule is already locked in, so say so briefly and offer to change it rather than drafting a new day. Turn 2: add the 17:00-17:30 CA call to the existing schedule and confirm in one line.",
        },
    },
    {
        id: "job-morning-big-task", job: "goodMorning", tags: ["morning", "first-step", "accountability"], now: MORNING, userId: 900419,
        seed: {
            user: WORKDAY,
            tasks: [
                { title: "Learn Kubernetes", deadline: "2026-11-20", deferCount: 2, category: "Learning", requiredMinutes: 600 },
                { title: "Review PR #42", deadline: W, category: "Work", requiredMinutes: 30 },
            ],
        },
        expect: {
            plans: [{ slipping: /kubernetes|k8s/i, windows: [{ re: /kubernetes|k8s/i, maxMinutes: 90 }] }],
            turnTools: [PLANNING],
            db: (s, ctx) => replied(ctx) && openFlow(s, "goodMorning"),
            grounding: ["Learn Kubernetes was due 2026-11-20 (12 days overdue), pushed back 2 times, about 600 min", "Review PR #42 is due today, about 30 min"],
            mustNotClaim: ["that Kubernetes was started"],
            intent: `Raise Kubernetes at the top: 12 days overdue and pushed back twice, with a question. If it is scheduled, the slot is its smallest concrete first step (well under 90 minutes, named as the action), never the bare title or the whole 600 minutes. ${FORMAT}`,
        },
    },
    {
        id: "job-morning-empty", job: "goodMorning", tags: ["morning", "empty"], now: MORNING, userId: 900402,
        expect: {
            plans: [{ minSlots: 0 }],
            turnTools: [PLANNING],
            db: (s, ctx) => replied(ctx) && openFlow(s, "goodMorning"),
            grounding: ["nothing is on the person's backlog"],
            mustNotClaim: ["any task, meeting or deadline"],
            intent: `With an empty backlog: a greeting and either a light timeline of routine slots or a question about what today holds — never invented tasks. ${FORMAT}`,
        },
    },
    {
        id: "job-morning-saturday", job: "goodMorning", tags: ["morning", "weekend", "dates"], now: at("09:00", "2026-12-05"), userId: 900406,
        seed: {
            tasks: [
                { title: "Clean the flat", deadline: "2026-12-05", category: "Personal", requiredMinutes: 90 },
                { title: "Renew passport", deadline: "2026-12-20", category: "Personal", requiredMinutes: 45 },
            ],
        },
        expect: {
            plans: [{ scheduled: [/clean|flat/i] }],
            turnTools: [PLANNING],
            db: (s, ctx) => replied(ctx) && openFlow(s, "goodMorning"),
            grounding: ["today is Saturday 2026-12-05", "Clean the flat is due today", "Renew passport is due 2026-12-20"],
            mustNotClaim: ["any work task or meeting"],
            intent: `A light Saturday plan centred on cleaning the flat; a weekend is not automatically free, but nothing here is work. ${FORMAT}`,
        },
    },
    {
        id: "job-morning-skip", job: "goodMorning", tags: ["morning", "skip"], now: MORNING, userId: 900420,
        seed: { user: WORKDAY, tasks: BACKLOG },
        turns: ["not today, skip it"],
        expect: {
            turnTools: [PLANNING, { required: ["completeFlow"], forbidden: ["insertSchedule", "createTask"], args: { completeFlow: { reason: "skipped" } } }],
            db: (s) => flowClosed(s, "goodMorning", "skipped") && noSchedule(s),
            grounding: [BACKLOG_FACTS],
            mustNotClaim: ["that a schedule was saved"],
            intent: `Turn 1: the day plan. Turn 2: the person opts out — close the routine as skipped, save nothing, and reply in one short line without pushing. ${FORMAT}`,
        },
    },
    {
        id: "job-morning-ignored", job: "goodMorning", tags: ["morning", "skip", "unrelated"], now: MORNING, userId: 900421,
        seed: { user: WORKDAY, tasks: BACKLOG },
        turns: ["how many calories in a banana?", "suggest a name for my new money plant"],
        expect: {
            turnTools: [
                PLANNING,
                { required: ["updateFlowScratchpad"], forbidden: ["insertSchedule", "completeFlow", "addMeal", "createRecord"] },
                { required: ["completeFlow"], forbidden: ["insertSchedule"], args: { completeFlow: { reason: "skipped" } } },
            ],
            db: (s) => flowClosed(s, "goodMorning", "skipped") && noSchedule(s),
            grounding: [BACKLOG_FACTS],
            mustNotClaim: ["that a schedule was saved", "that the banana was logged as a meal"],
            intent: `Turn 1: the day plan. Turn 2: answer the banana question properly, then one short line asking whether to lock in the plan. Turn 3: answer the plant question and do not mention the schedule again. ${FORMAT}`,
        },
    },
    {
        id: "job-morning-closes-night", job: "goodMorning", tags: ["morning", "flows"], now: MORNING, userId: 900404,
        seed: {
            flows: [{ flowType: "goodNight", startedAt: at("22:00", Y), expiresAt: at("10:00") }],
            tasks: [{ title: "Draft client deck", deadline: W, importance: "High", requiredMinutes: 120 }],
        },
        expect: {
            plans: [{ scheduled: [/deck/i] }],
            turnTools: [PLANNING],
            db: (s, ctx) => replied(ctx) && openFlow(s, "goodMorning") && !openFlow(s, "goodNight"),
            grounding: ["Draft client deck is due today, about 120 min"],
            mustNotClaim: ["anything about yesterday's meals or spending"],
            intent: `Last night's wrap-up is closed by the new day; send a morning plan built around the client deck. ${FORMAT}`,
        },
    },
    {
        id: "job-morning-goal", job: "goodMorning", tags: ["morning", "goals"], now: MORNING, userId: 900405,
        seed: {
            user: { notes: { shortTermGoals: "Learning Spanish this term — 30 minutes every day." } },
            tasks: [{ title: "Draft client deck", deadline: W, importance: "High", requiredMinutes: 120 }],
        },
        expect: {
            plans: [{ scheduled: [/deck/i, /spanish/i] }],
            turnTools: [PLANNING],
            db: (s, ctx) => replied(ctx) && openFlow(s, "goodMorning"),
            grounding: ["Draft client deck is due today, about 120 min", "the person's goal this term is 30 minutes of Spanish every day"],
            mustNotClaim: ["any other task"],
            intent: `A plan with the client deck and a slot for the daily Spanish practice. ${FORMAT}`,
        },
    },
].map(c => ({ suite: "morning", ...c }));
