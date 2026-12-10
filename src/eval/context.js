// Who each case's person is, unless its seed says otherwise.
export const PERSON = { name: "Aarav", timezone: "Asia/Kolkata", currency: "INR", about: "Software engineer in Bengaluru, lives alone." };

/** The person a seed describes, shaped as knownBefore reads a user, without seeding one. */
export function seededPerson({ notes = {}, ...user } = {}) {
    const all = { ...notes, about: notes.about ?? PERSON.about };
    return { ...PERSON, ...user, notes: Object.fromEntries(Object.entries(all).map(([k, text]) => [k, { text }])) };
}

// What was on record before the exchange, in plain lines for the judge. Built from the case seed.
const LABELS = { about: "About", routine: "Routine", habits: "Habits", shortTermGoals: "Short-term goals", longTermGoals: "Long-term goals", behaviour: "Behaviour" };

export function knownBefore(user, seed = {}) {
    const lines = [`The person: ${user.name}, timezone ${user.timezone}, currency ${user.currency}.`];
    for (const [key, label] of Object.entries(LABELS)) {
        const text = user.notes?.[key]?.text;
        if (text) lines.push(`Notes, ${label}: ${text}`);
    }

    const before = [];
    for (const m of seed.meals ?? []) {
        before.push(`Meal logged for ${m.day}, ${m.mealType}: ${m.items.map(i => `${i.name} (${i.quantity}, ${i.calories} kcal)`).join(", ")}`);
    }
    for (const e of seed.expenses ?? []) before.push(`Expense logged for ${e.day}: ${e.name} ₹${e.amount} (${e.category})`);
    for (const t of seed.tasks ?? []) {
        const bits = [t.status ?? "Pending", `due ${t.deadline}`];
        if (t.importance) bits.push(`${t.importance} importance`);
        if (t.requiredMinutes) bits.push(`about ${t.requiredMinutes} min`);
        if (t.deferCount) bits.push(`pushed back ${t.deferCount} times`);
        before.push(`Task "${t.title}": ${bits.join(", ")}`);
    }
    for (const d of seed.schedule ?? []) {
        for (const s of d.slots) before.push(`Planned for ${d.day}: ${s.startTime}-${s.endTime} ${s.title} (${s.status ?? "Planned"})`);
    }
    for (const p of seed.performed ?? []) before.push(`Work logged for ${p.day}: ${p.title}, ${p.minutes} min (not linked to a task)`);
    if (!seed.performed?.length) lines.push("No work has been logged in the last 7 days.");
    for (const r of seed.reminders ?? []) before.push(`Reminder "${r.title}" at ${r.at.replace("T", " ").slice(0, 16)}${r.cron ? `, repeating ${r.cron}` : ""} (${r.status ?? "active"})`);
    for (const f of seed.flows ?? []) before.push(`Routine still open: ${f.flowType}, started ${f.startedAt.replace("T", " ").slice(0, 16)}`);
    for (const c of seed.chat ?? []) before.push(`At ${c.at.replace("T", " ").slice(0, 16)} the person said "${c.user}" and the assistant replied "${c.assistant}"`);

    return [...lines, ...(before.length ? before : ["Nothing else was on record before this exchange."])];
}
