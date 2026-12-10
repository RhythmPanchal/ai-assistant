import { Double } from "mongodb";
import { getDB } from "../tools/mongo/mongoClient.js";
import { RealDate } from "./clock.js";
import { PERSON } from "./context.js";
import { readTurn } from "./turns.js";
import { EVAL_DB } from "./util.js";

const TZ = PERSON.timezone;

// Everything a turn can write for a user, wiped before and after each case.
const USER_COLLECTIONS = [
    "users", "userIdentity", "dietRegister", "taskRegister", "expenseRegister", "chatHistory",
    "activeFlows", "triggerJob", "chatSummary", "userFact", "llmUsage", "taskCalendar",
    "userSchedule", "llmTrace",
];

// What a case's checks and the report read back after the run.
const SNAPSHOT_COLLECTIONS = [
    "dietRegister", "expenseRegister", "taskCalendar", "taskRegister",
    "userSchedule", "triggerJob", "activeFlows",
];

export async function evalDb() {
    const db = await getDB();
    if (/prod/i.test(db.databaseName) || !/eval/i.test(db.databaseName)) {
        throw new Error(`Refusing to run eval against "${db.databaseName}" — it writes rows. Use ${EVAL_DB}.`);
    }
    return db;
}

export async function wipe(userId) {
    if (!Number.isInteger(userId) || userId < 900000) throw new Error(`eval userId ${userId} is not in the eval range`);
    const db = await evalDb();
    await Promise.all(USER_COLLECTIONS.map(c => db.collection(c).deleteMany({ userId })));
}

const at = (local) => new RealDate(local.length === 10 ? `${local}T00:00:00+05:30` : `${local}+05:30`);
const dayStart = (day) => at(day);
const month = (day) => at(`${day}T12:00:00`).toLocaleDateString("en-GB", { timeZone: TZ, month: "long" });
const weekday = (day) => at(`${day}T12:00:00`).toLocaleDateString("en-GB", { timeZone: TZ, weekday: "long" });
const note = (text) => ({ text: text ?? null, previousText: null, updatedAt: text ? at("2026-11-20T10:00:00") : null });

function userDoc(userId, u = {}) {
    const { notes = {}, preferences = {}, ...rest } = u;
    return {
        userId,
        name: PERSON.name,
        timezone: TZ,
        locale: "en-IN",
        currency: PERSON.currency,
        status: "active",
        enabledSkills: null,
        onboardedAt: at("2026-10-01T10:00:00"),
        welcomedAt: at("2026-10-01T10:00:00"),
        apiKeys: null,
        evalUser: true,
        preferences: { triggersOptIn: true, morningHour: 9, nightHour: 22, dayStartHour: 4, llmTrace: false, ...preferences },
        notes: {
            about: note(notes.about ?? PERSON.about),
            routine: note(notes.routine),
            habits: note(notes.habits),
            shortTermGoals: note(notes.shortTermGoals),
            longTermGoals: note(notes.longTermGoals),
            behaviour: note(notes.behaviour),
            lastNudgedAt: null,
        },
        createdAt: at("2026-10-01T10:00:00"),
        updatedAt: at("2026-10-01T10:00:00"),
        ...rest,
    };
}

const byDay = (rows) => rows.reduce((m, r) => m.set(r.day, [...(m.get(r.day) ?? []), r]), new Map());
const sum = (xs, f) => xs.reduce((n, x) => n + (f(x) || 0), 0);

/** Writes a case's seed straight into the collections, never through the code under test. Returns ids by title. */
export async function seed(userId, s = {}) {
    const db = await evalDb();
    const ids = {};
    const insert = async (coll, docs) => {
        if (!docs.length) return [];
        const { insertedIds } = await db.collection(coll).insertMany(docs);
        return Object.values(insertedIds);
    };

    const user = userDoc(userId, s.user);
    await db.collection("users").insertOne(user);

    await insert("dietRegister", [...byDay(s.meals ?? [])].map(([day, list]) => {
        const meals = list.map(m => ({
            mealType: m.mealType,
            items: m.items,
            mealCalories: sum(m.items, i => i.calories),
        }));
        return {
            userId, date: dayStart(day), month: month(day), year: Number(day.slice(0, 4)), meals,
            dailyTotals: {
                caloriesConsumed: sum(meals, m => m.mealCalories),
                protein: sum(list.flatMap(m => m.items), i => i.protein),
                carbs: sum(list.flatMap(m => m.items), i => i.carbs),
                fat: sum(list.flatMap(m => m.items), i => i.fat),
            },
            createdAt: dayStart(day),
        };
    }));

    await insert("expenseRegister", (s.expenses ?? []).map(e => ({
        userId, name: e.name, amount: new Double(e.amount), category: e.category,
        ...(e.paymentMethod ? { paymentMethod: e.paymentMethod } : {}),
        date: dayStart(e.day), month: month(e.day), year: Number(e.day.slice(0, 4)), createdAt: dayStart(e.day),
    })));

    const taskRows = (s.tasks ?? []).map(t => {
        const deadline = at(t.deadline.length === 10 ? `${t.deadline}T23:59:00` : t.deadline);
        return {
            userId, title: t.title, requiredMinutes: t.requiredMinutes ?? null, importance: t.importance ?? null,
            priorityScore: null, category: t.category ?? null, deadline, status: t.status ?? "Pending",
            recurring: null, scheduledEventId: null, completedAt: null, notes: null,
            deferCount: t.deferCount ?? 0, originalDeadline: deadline,
            createdAt: at("2026-11-25T10:00:00"), updatedAt: at("2026-11-25T10:00:00"),
        };
    });
    (await insert("taskCalendar", taskRows)).forEach((id, i) => { ids[taskRows[i].title] = String(id); });

    await insert("userSchedule", (s.schedule ?? []).map(d => ({
        userId, date: dayStart(d.day), day: weekday(d.day),
        slots: d.slots.map((x, i) => ({
            slotId: `slot_${i + 1}`, startTime: x.startTime, endTime: x.endTime, title: x.title,
            category: x.category ?? null, priority: x.priority ?? null, status: x.status ?? "Planned",
            notes: null, taskRef: x.task ? ids[x.task] ?? null : null,
        })),
        summary: null, motivationalNote: null, createdAt: dayStart(d.day), updatedAt: dayStart(d.day),
    })));

    await insert("taskRegister", [...byDay(s.performed ?? [])].map(([day, list]) => ({
        userId, date: dayStart(day), month: month(day), year: Number(day.slice(0, 4)),
        performedTasks: list.map(p => ({
            title: p.title, actualDurationMinutes: p.minutes, status: p.status ?? "Completed",
            category: p.category ?? null,
        })),
        createdAt: dayStart(day),
    })));

    const reminderRows = (s.reminders ?? []).map(r => ({
        title: r.title, userId, type: r.cron ? "recurring" : "one_time", recurring: Boolean(r.cron),
        cronPattern: r.cron ?? null, timeZone: TZ, actionType: "sendReminder",
        payload: { userId, text: r.text ?? r.title }, status: r.status ?? "active", attempts: 0, maxAttempts: 3,
        lastExecutedAt: null, nextExecutionAt: at(r.at), expiryDate: null, failedAt: null, reminderResponse: null,
        createdAt: at("2026-11-30T10:00:00"), updatedAt: at("2026-11-30T10:00:00"),
    }));
    (await insert("triggerJob", reminderRows)).forEach((id, i) => { ids[reminderRows[i].title] = String(id); });

    await insert("activeFlows", (s.flows ?? []).map(f => ({
        userId, flowType: f.flowType, state: f.state ?? "open", startedAt: at(f.startedAt), expiresAt: at(f.expiresAt),
        closedAt: null, closedBy: null, reason: null, scratchpad: null,
        createdAt: at(f.startedAt), updatedAt: at(f.startedAt),
    })));

    await insert("chatHistory", (s.chat ?? []).map((t, i) => ({
        conversationId: `seed-${userId}-${i}`, userId, source: "telegram",
        messages: [
            { role: "user", content: t.user, timestamp: at(t.at) },
            { role: "assistant", content: t.assistant, timestamp: at(t.at) },
        ],
        createdAt: at(t.at),
    })));

    return { user, ids };
}

export async function snapshot(userId) {
    const db = await evalDb();
    const entries = await Promise.all(SNAPSHOT_COLLECTIONS.map(async c => [c, await db.collection(c).find({ userId }).toArray()]));
    const user = await db.collection("users").findOne({ userId });
    return { ...Object.fromEntries(entries), user };
}

/** The turns this case produced, oldest first, as chatHistory stores them. */
export async function turnsOf(userId) {
    const db = await evalDb();
    const docs = await db.collection("chatHistory")
        .find({ userId, conversationId: { $not: /^seed-/ } })
        .sort({ "messages.0.timestamp": 1 })
        .toArray();
    return docs.map(readTurn);
}
