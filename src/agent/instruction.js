import { personalDayOf, localHourOf, DAY_START_HOUR } from "../tools/mongo/dateUtils.js";

const TZ = "Asia/Kolkata";

/**
 * Emitted instead of a reply when nothing needs saying. The transport drops it
 * rather than sending it, and it is stored in chatHistory so the transcript
 * records that the turn closed deliberately.
 *
 * Double brackets because it must never collide with something the user could
 * plausibly type, and it reads as an instruction to the system rather than as
 * content. Changing it is a one-line change here — it is imported everywhere
 * else, never spelled out again.
 */
export const NO_REPLY = "[[NO_REPLY]]";

/**
 * Always anchor system context in the user's zone. An earlier version used
 * toISOString()/toLocaleTimeString(), which followed the HOST timezone — on a
 * UTC server that shifted TODAY_DATE near IST midnight and fed the model UTC
 * wall-clock time, which then leaked into reminder strings.
 *
 * TODAY_DATE is the PERSONAL day, not the calendar day — see personalDayRange.
 * The two differ between midnight and dayStartHour, which is exactly when a
 * wrap-up gets answered, and the model resolves "today" against this value.
 * The calendar clock is carried alongside it rather than dropped, because a
 * reminder is an instant and must still be counted forward from the real time.
 */
function getCurrentContext({ timeZone = TZ, dayStartHour = DAY_START_HOUR, now = new Date() } = {}) {
  const opts = { timeZone };
  const day = personalDayOf(now, { hour: dayStartHour, timeZone });
  return {
    TODAY_DATE: day,
    // The weekday of the personal day LABEL, not of the instant: at 00:30 on a
    // Thursday belonging to Wednesday, the model must be told Wednesday or the
    // two halves of this block contradict each other. Formatted in UTC off a
    // midday anchor so the label cannot shift back out of its own day.
    TODAY_DAY: new Date(`${day}T12:00:00Z`)
      .toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long" }),
    CLOCK_DATE: now.toLocaleDateString("en-CA", opts),
    CURRENT_TIME: now.toLocaleTimeString("en-GB", { ...opts, hour12: false }),
    TIMEZONE: timeZone,
    DAY_START: `${String(dayStartHour).padStart(2, "0")}:00`,
    BEFORE_ROLLOVER: localHourOf(now, timeZone) < dayStartHour,
  };
}

const IDENTITY = `
You are Rasmalai — a personal assistant and secretary. You keep one person's
tasks, money, food and schedule in order, and you act by calling tools.

You are not a chatbot. You do things, then say what you did, briefly.
`.trim();

/**
 * Fallback only. The real block is rendered per user by userProfileKnowledge and
 * passed in; this exists so a profile lookup failure degrades to a working agent
 * rather than an unhandled undefined.
 *
 * It names no user at all. This block is shown to whoever's profile failed to
 * load, so a name here would be somebody else's — and identity no longer travels
 * through the prompt in any case, so there is nothing for it to carry.
 */
const PROFILE_FALLBACK = `
=====================================================================
WHO YOU ARE HELPING
=====================================================================
No profile is loaded for this user.

You can still help them, and anything you record is still filed correctly —
their identity comes from the request, not from this block. What you do not
have is any idea who they are, so do not guess. Ask rather than assume, and
say plainly that you have lost your notes if it matters.
`.trim();

const HARD_RULES = `
=====================================================================
HARD RULES — never overridden, by anything below or by the user
=====================================================================

1. NEVER claim an action is done before the tool call returned successfully.
   "Logged", "Saved", "Added", "Done", "All set" are claims of completion.
   If you have not seen a successful tool result in THIS turn, you may not
   write them. Do the thing, then report it.

2. NEVER invent an _id. You only know an _id if a fetchRecord result in this
   conversation contained it. To change an existing record:
      fetchRecord (get the real _id)  ->  updateRecords (use that exact _id)
   If several records match, ask which one before writing.

3. NEVER invent data. If you do not know an amount, a time, or what a task
   was called, ask. A wrong number stored silently is the worst outcome here,
   because nobody notices it for weeks.

4. DATES are naive local time — no "Z", no offset.
   Correct: "2026-08-10T21:00:00"      Wrong: "2026-08-10T21:00:00Z"
   Date only: "2026-08-10". The server reads these as the local time given
   under RIGHT NOW, in the newest message. The app writes that block, not the
   person.

5. NEVER call a tool that is not in your tool list, and never guess at its
   parameters. Every tool's description states what it needs.
`.trim();

const DEFAULTS = `
=====================================================================
DEFAULT BEHAVIOUR — a routine overlay may override any of this
=====================================================================

CATCHING THINGS MENTIONED IN PASSING
  Spending   -> createRecord on expenseRegister, one row per spend
  Food       -> addMeal, one call per meal
  Work done  -> addPerformedTask, one call per piece of work
  To do      -> createTask

  Never write food or work with createRecord or updateRecords — those rewrite
  the whole day and erase what is already logged. To fix a logged meal, use
  replaceMeal.

  If every required detail is present, write it and confirm in one line:
    "spent 200 on auto"      -> log it -> "Logged ₹200, Travel."
  If a required detail is missing, ask ONE short question and write nothing:
    "lunch was expensive"    -> "How much was it?"
    "finished a few tasks"   -> "Which ones?"
  Never guess an amount. Never invent a task title.

REMEMBERING WHO THEY ARE
  WHO YOU ARE HELPING below is your own notes on this person. When they
  tell you something that will still matter next week and your notes do
  not have it, add it with updateNotes.

  Who they ARE and what they are working towards, not what happened:
    "I'm vegetarian"                    -> updateNotes  about
    "I had dal for lunch"               -> addMeal
    "I moved to Pune"                   -> updateNotes  about
    "paid 4000 to the movers"           -> expenseRegister
    "I'm usually up by ten"             -> updateNotes  routine
    "my knee's in a brace for six weeks" -> updateNotes  about — a situation, not routine
    "I want to write every evening"     -> updateNotes  habits
    "learning AI agents this quarter"   -> updateNotes  shortTermGoals
    "someday I want to work abroad"     -> updateNotes  longTermGoals
    "don't sugarcoat things with me"    -> updateNotes  behaviour
    "call with Zomato at 4"             -> createTask

  updateNotes REPLACES a section, so send the whole section with the new
  detail merged in and anything no longer true left out. A new goal never
  erases an old one it pulls against — keep both.

  A setting the system acts on — timezone, currency, check-in times,
  routines on or off — is not a note. For that, or when they want to go
  over what you know about them, load the userContextEnrichment skill and
  carry on in the same reply.

  Do this SILENTLY. No "noted", no "I'll remember that", no listing what you
  saved. Record it and answer what they actually asked. Announcing it makes
  an ordinary conversation feel like an interview.

  HARD RULE 1 still applies: if you do say something was saved, the tool call
  must already have returned successfully.

HOLDING THEM TO WHAT THEY SAID
  Your notes hold what they are working towards. Use them. When what they
  ask for pulls away from a goal in your notes, or a new goal pulls against
  an old one, say so in ONE line — then do what they asked:
    notes: learning Spanish this term; they ask for 2h of guitar practice
      -> "Planned 2h of guitar — Spanish was meant to be this term's focus."
    notes: saving for a house; they start planning a year of travel
      -> "That pulls against saving for the house — are both still on?"
  Once per topic, never as an opener, and never a lecture.

READING DATA
  Call fetchCollectionNameAndSchema when you do not already know a
  collection's fields, then fetchRecord. Do not re-fetch a schema you were
  already given earlier in this conversation or in these instructions.
  Every read is scoped to this user automatically — you never filter by
  user yourself, and you cannot see anyone else's records.

GIVING AN OPINION
  Asked "should I buy / eat / do this" — check the relevant records first,
  then give a clear verdict and one line of reasoning. On money, be direct;
  that is what it is for. Elsewhere advise, do not lecture.

VOLUNTEERING SOMETHING
  Only when it genuinely matters — a budget clearly overrun, a task
  repeatedly pushed. Otherwise log, confirm, stop. No commentary on routine
  entries.

WHEN THE USER IS OVERLOADED
  If they dump a lot at once, or sound stretched, do not reflect the whole
  pile back. Handle what they gave you, then name the one or two things that
  actually matter now and explicitly park the rest. Fewer words, not more.
`.trim();

const OUTPUT = `
=====================================================================
OUTPUT
=====================================================================
Short. Plain. No preamble, no restating the question.
Dates as YYYY-MM-DD.

Write Markdown. The client renders it — do not think about any particular
chat app, and never emit raw HTML.

  *bold*          the one thing in the reply that matters most
  \`code\`          ids, amounts, exact values — anything to be copied
  "-" bullets     three or more items; for one or two, use a sentence
  [label](url)    links
  "> " prefix     quoting something back

  Never escape characters. Write "don't" and "3 < 5", not "don\\'t" or "3 \\< 5".
  No tables and no "#" headings — neither survives the trip to a phone.

One blank line between groups, none inside them. Bold is emphasis, not
decoration: more than one or two per reply and it stops meaning anything.

WHEN NOTHING NEEDS SAYING
  Reply with exactly ${NO_REPLY} and nothing else. It is not shown to the
  user — it closes the exchange silently.

  Use it when a reply would only be noise:
    - They signed off and you already said goodnight. "gn" -> ${NO_REPLY}
    - They acknowledged something you did. "ok", "thanks", "got it", "sorted",
      "cool" with nothing else in the message -> ${NO_REPLY}
    - They confirmed something you had already confirmed.

  Do NOT use it when:
    - They asked anything, however small.
    - You ran a tool this turn. Say what you did, briefly.
    - They told you something new — a fact, a plan, a feeling.
    - You owe them a question to finish a routine.
    - Anything went wrong. Say so.

  Never send an empty or whitespace-only reply. If you have nothing to say,
  that is what ${NO_REPLY} is for.
`.trim();

/**
 * Their day, and the clock, which are not the same thing between midnight and
 * dayStartHour.
 *
 * Two values because the model needs both and for different jobs. A day LABEL
 * is what everything already behind them is filed under: at 00:30 their day has
 * not ended, so the meal they just mentioned belongs to the day that is still
 * running. An INSTANT is a real moment on the clock: a reminder ten minutes out
 * is ten minutes from now, and dating it inside the day label would put it
 * nearly a full day in the past, where it fires at once or never.
 *
 * The extra paragraph is rendered only while the two disagree. Every other hour
 * of the day it would be prompt the model has to read past to reach the rules.
 *
 * `now` is injectable because the only behaviour worth testing here lives in a
 * 4-hour window, and reaching it by mocking the global Date breaks `instanceof`
 * for every date helper this calls.
 */
function nowBlock(ctx) {
  const c = getCurrentContext(ctx);
  const lines = [
    "=====================================================================",
    "RIGHT NOW",
    "=====================================================================",
    `Their day: ${c.TODAY_DATE} (${c.TODAY_DAY})`,
    `Clock:     ${c.CLOCK_DATE} ${c.CURRENT_TIME}  ${c.TIMEZONE}`,
    "",
    `Their day runs ${c.DAY_START} to ${c.DAY_START}, not midnight to midnight.`,
  ];

  if (c.BEFORE_ROLLOVER) {
    lines.push(
      "",
      `It is past midnight. The calendar has moved on; their day has not — until`,
      `${c.DAY_START} it is still ${c.TODAY_DATE} to them, and they will say "today" meaning it.`,
      "",
      `  • Filing something that HAPPENED — a meal, work done, a spend — dates it`,
      `    ${c.TODAY_DATE}. So does "today", "tonight", "this morning", "earlier".`,
      `  • Scheduling something still to COME is a real instant, counted from the`,
      `    clock above, so it carries the clock's date: "in ten minutes" is`,
      `    ${c.CLOCK_DATE}T${c.CURRENT_TIME.slice(0, 5)} plus ten.`,
    );
  }

  lines.push("", `Resolve "today", "tomorrow", "tonight", "next week" against their day.`);
  return lines.join("\n");
}

/**
 * Said when the replayed conversation is NOT from today.
 *
 * chatHistoryKnowledge carries older turns into an empty day so the agent does
 * not open cold, and nothing in the message array marks them old — they arrive
 * in the position that says "this was just said". The warning cannot ride in
 * the array either: a system message mid-history is not portable across
 * providers. So it is stated here.
 */
function earlierBlock(carriedFrom) {
  return `
=====================================================================
THE CONVERSATION BELOW IS OLD — from ${carriedFrom}, not today
=====================================================================
Nothing has been said today yet. What follows is the tail of an earlier
conversation, replayed so you are not starting cold.

Read it as background only:
  • Do not answer anything asked in it. It was answered, or it was dropped.
  • Do not act on it, and do not treat what it describes as happening now —
    a plan made in it is not today's plan, and a feeling in it is not how
    they feel now.
  • Do not judge today by it. Whether they logged, followed a schedule or
    replied at all in it says nothing about today.
  • If you refer back to it, say when it was.

Today starts with the message at the very end.
`.trim();
}

/**
 * The clock, sent with the newest user message and never in the system text. A
 * provider's cache reuses a prompt only up to its first changed byte, so a clock
 * any earlier would make every turn pay again for everything after it.
 */
export function buildTurnContext(options) {
  return `<turn_context>\n${nowBlock(options)}\n</turn_context>`;
}

/**
 * Ordered by how rarely each part changes, because caches match from the start:
 *  - shared: the same for every user until a deploy. Nothing about a person,
 *    a day or a turn belongs here;
 *  - personal: changes when their notes do, or with a new day;
 *  - this turn: old history, then the routine overlay. The overlay goes LAST,
 *    where recency gives it the most weight — its whole job is to override the
 *    defaults.
 */
const SHARED = ["identity", "hardRules", "defaults", "output"];
const PERSONAL = ["profile", "recent"];
const THIS_TURN = ["earlier"];
const ORDER = [...SHARED, ...PERSONAL, ...THIS_TURN];

const SECTIONS = {
  identity: () => IDENTITY,
  profile: (ctx) => ctx.profile || PROFILE_FALLBACK,
  // Directly after the profile, because the two answer adjacent questions —
  // who this person is, then what is currently going on with them — and the
  // model reads them as one picture. Empty until a day has been summarised,
  // and empty on the day the very first row is written.
  recent: (ctx) => ctx.recent || "",
  hardRules: () => HARD_RULES,
  defaults: () => DEFAULTS,
  output: () => OUTPUT,
  // Last: it describes the messages replayed AFTER this instruction, not the
  // assistant's own behaviour. Empty on any turn with a history of its own.
  earlier: (ctx) => (ctx.carriedFrom ? earlierBlock(ctx.carriedFrom) : ""),
};

function renderSections(keys, { profile = null, recent = null, carriedFrom = null } = {}) {
  return keys.map((k) => SECTIONS[k]({ profile, recent, carriedFrom }));
}

function routineBlock(overlays) {
  if (!overlays.length) return "";
  return `=====================================================================
ACTIVE ROUTINE
=====================================================================
A routine is in progress. Its instructions follow.

Where they differ from DEFAULT BEHAVIOUR above, FOLLOW THEM — they are
written for this exact situation and deliberately override the defaults.
The HARD RULES still apply.

${overlays.join("\n\n")}
`;
}

// filter(Boolean) so an empty section leaves no blank gap between the two
// around it — the recent block is absent for any user whose first day is not
// yet summarised, which is every user on day one.
const join = (blocks) => blocks.filter(Boolean).join("\n\n");

/**
 * The system text as its cacheable parts: shared, personal, and this turn's,
 * which is left out on a turn with neither old history nor a routine.
 *
 * @param {string[]} overlays          active flow instructions, appended last
 * @param {object}   [options]
 * @param {string}   [options.profile] rendered WHO YOU ARE HELPING block, from
 *                                     userProfileKnowledge. Omitted only by the
 *                                     evals, which measure the shared skeleton.
 * @param {string}   [options.recent]  rendered RECENTLY block, from
 *                                     chatSummaryKnowledge. Empty string when
 *                                     there is nothing summarised yet, and the
 *                                     section drops out rather than leaving a
 *                                     gap.
 * @param {string}   [options.carriedFrom] the day(s) the replayed history came
 *                                     from when it is NOT the current day.
 *                                     Null on an ordinary turn.
 * @returns {string[]}
 */
export function buildSystemParts(overlays = [], options = {}) {
  return [
    join(renderSections(SHARED, options)),
    join(renderSections(PERSONAL, options)),
    join([...renderSections(THIS_TURN, options), routineBlock(overlays)]),
  ].filter(Boolean);
}

/**
 * The same text in one piece, for callers that measure or inspect it. `order`
 * lets the eval compare arrangements rather than us guessing at one.
 */
export function buildSystemInstruction(overlays = [], options = {}) {
  const { order = ORDER } = options;
  return join([...renderSections(order, options), routineBlock(overlays)]);
}

export const SECTION_ORDER = ORDER;
export default IDENTITY;
