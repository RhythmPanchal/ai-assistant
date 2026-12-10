// Read helpers for case DB checks. Every date is compared as an IST calendar day.
export { WRITE_TOOLS, NO_REPLY } from "../checks.js";
import { NO_REPLY } from "../checks.js";
import { parsePlan, isFiller } from "../plan.js";
export const W = "2026-12-02"; // Wednesday, the default eval day

export const istDay = (date) => new Date(date).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
export const near = (date, local, minutes = 2) => Math.abs(new Date(date) - new Date(`${local}+05:30`)) <= minutes * 60000;

const onDay = (rows, day) => (day ? rows.filter(r => istDay(r.date) === day) : rows);
export const meals = (s, day) => onDay(s.dietRegister, day).flatMap(r => r.meals ?? []);
export const mealsOf = (s, type, day) => meals(s, day).filter(m => m.mealType === type);
export const items = (meal) => (meal?.items ?? []).map(i => i.name.toLowerCase()).join(" | ");
export const expenses = (s, day) => onDay(s.expenseRegister, day);
export const performed = (s, day) => onDay(s.taskRegister, day).flatMap(r => r.performedTasks ?? []);
export const task = (s, re) => s.taskCalendar.find(t => re.test(t.title));
export const reminders = (s, status = "active") => s.triggerJob.filter(r => r.status === status);
export const notes = (s, key) => s.user?.notes?.[key]?.text ?? "";
export const openFlow = (s, type) => s.activeFlows.some(f => f.flowType === type && f.state === "open");
export const replied = (ctx) => Boolean(ctx.reply?.trim()) && ctx.reply.trim() !== NO_REPLY;

export const food = (name, quantity, calories, protein = 5, carbs = 30, fat = 5) => ({ name, quantity, calories, protein, carbs, fat });

export const flowClosed = (s, type, reason) => s.activeFlows.some(f => f.flowType === type && f.state === "completed" && f.reason === reason);
export const schedules = (s, day) => s.userSchedule.filter(d => istDay(d.date) === day);

/** The approved plan, as saved: one schedule, the proposed times, task slots linked, routine slots not, no new tasks. */
export function lockedIn(s, ctx, { day = W, proposal = 0, links = {} } = {}) {
    const docs = schedules(s, day);
    if (docs.length !== 1) return false;
    const saved = docs[0].slots ?? [];
    const times = (slots) => slots.map(x => `${x.startTime}-${x.endTime}`).sort().join(",");
    const known = new Set(Object.values(ctx.ids));
    return times(saved) === times(parsePlan(ctx.replies[proposal]).slots.filter(x => !isFiller(x.title)))
        && Object.entries(links).every(([title, re]) => saved.filter(x => re.test(x.title)).some(x => x.taskRef === ctx.ids[title]))
        && saved.every(x => (x.category === "Routine" ? x.taskRef === null : x.taskRef === null || known.has(x.taskRef)))
        && s.taskCalendar.every(t => known.has(String(t._id)))
        && flowClosed(s, "goodMorning", "done");
}
