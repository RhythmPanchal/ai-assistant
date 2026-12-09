// Read helpers for case DB checks. Every date is compared as an IST calendar day.
export { WRITE_TOOLS } from "../checks.js";
export const NO_REPLY = "[[NO_REPLY]]";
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
