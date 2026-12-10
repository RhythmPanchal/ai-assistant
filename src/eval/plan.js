// The morning plan as text: parse its slot lines and check them against the routine's own layout.
const SLOT = /^[\s\-*•`]*(\d{1,2}):(\d{2})\s*[-–—]\s*(\d{1,2}):(\d{2})`?\s*(.*)$/;
const minutes = (h, m) => Number(h) * 60 + Number(m);
const clock = (t) => `${String(Math.floor(t / 60) % 24).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
const clean = (s) => s.replace(/[`*_]/g, "").trim();

// Routine blocks need no reason and may run long; a free or open gap is not a slot at all.
const ROUTINE = /^(breakfast|lunch|dinner|meal|snack|break|coffee|tea|commute|travel|wind[- ]?down|walk|gym|workout|exercise|sleep|shower|get(?:ting)? ready|set ?up|routine)\b/i;
export const isFiller = (title) => /^(free|open|buffer|slack|work|job|office)\b|nothing planned|not planned/i.test(title);
const exempt = (title) => ROUTINE.test(title) || isFiller(title);

export function parsePlan(text = "") {
    const lines = text.split("\n");
    const slots = [];
    lines.forEach((line, index) => {
        const m = line.match(SLOT);
        if (!m) return;
        const start = minutes(m[1], m[2]);
        let end = minutes(m[3], m[4]);
        if (end <= start) end += 24 * 60; // 21:30-00:00 runs past midnight
        const rest = clean(m[5]);
        const cut = rest.search(/\s+[—–-]\s+|[:.,]\s+|\s+\(/);
        const title = (cut === -1 ? rest : rest.slice(0, cut)).replace(/[.,:;]+$/, "").trim();
        const why = cut === -1 ? "" : rest.slice(cut).replace(/^[\s—–\-:.,(]+/, "").trim();
        slots.push({ index, start, end, startTime: clock(start), endTime: clock(end), title, why, line });
    });
    return { lines: lines.filter(l => l.trim()), slots };
}

/**
 * spec: { from: "HH:mm", minSlots = 1, maxLines = 22, longOk: /re/, cover: [/re/], scheduled: [/re/], notScheduled: [/re/],
 *         slipping: /re/, windows: [{ re, notBefore, notAfter, maxMinutes }] }
 */
export function checkPlan(text, spec = {}) {
    const { lines, slots } = parsePlan(text ?? "");
    const problems = [];
    const at = (t) => minutes(...t.split(":"));

    if (slots.length < (spec.minSlots ?? 1)) problems.push(`only ${slots.length} slot lines`);
    for (const [i, s] of slots.entries()) {
        if (!s.why && !exempt(s.title)) problems.push(`no reason on "${s.line.trim()}"`);
        if (s.end - s.start > 120 && !exempt(s.title) && !spec.longOk?.test(s.title)) problems.push(`${s.startTime}-${s.endTime} ${s.title} is over 2h`);
        const prev = slots[i - 1];
        if (prev && s.start < prev.start) problems.push(`${s.startTime} is out of order`);
        if (prev && s.start < prev.end) problems.push(`${s.startTime} overlaps ${prev.startTime}-${prev.endTime}`);
    }
    if (spec.from && slots[0] && slots[0].start < at(spec.from) - 15) problems.push(`starts ${slots[0].startTime}, before ${spec.from}`);

    for (const re of spec.cover ?? []) if (!re.test(text)) problems.push(`never mentions ${re}`);
    for (const re of spec.scheduled ?? []) if (!slots.some(x => re.test(x.title))) problems.push(`no slot for ${re}`);
    for (const re of spec.notScheduled ?? []) {
        const s = slots.find(x => re.test(x.title));
        if (s) problems.push(`schedules ${s.title}`);
    }
    if (spec.slipping) {
        const named = text.search(spec.slipping);
        if (named === -1 || (slots[0] && named > text.indexOf(slots[0].line))) problems.push(`${spec.slipping} not raised before the timeline`);
    }
    for (const w of spec.windows ?? []) {
        for (const s of slots.filter(x => w.re.test(x.title))) {
            if (w.notBefore && s.start < at(w.notBefore)) problems.push(`${s.title} before ${w.notBefore}`);
            if (w.notAfter && s.end > at(w.notAfter)) problems.push(`${s.title} after ${w.notAfter}`);
            if (w.maxMinutes && s.end - s.start > w.maxMinutes) problems.push(`${s.title} longer than ${w.maxMinutes} min`);
        }
    }

    if (lines.length > (spec.maxLines ?? 22)) problems.push(`${lines.length} lines`);
    if (slots.length && !/\?|\b(confirm|lock|change|ok(ay)?)\b/i.test(lines.at(-1) ?? "")) problems.push("does not end by asking to confirm");
    if ((text.match(/\?/g) ?? []).length > 2) problems.push("more than two questions");
    return { pass: problems.length === 0, problems, slots: slots.map(({ startTime, endTime, title }) => ({ startTime, endTime, title })) };
}
