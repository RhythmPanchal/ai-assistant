/**
 * Messages for evalReactions.js, and the emoji each should get.
 *
 * Keep them out of the picker's prompt: a message that appears there measures
 * the prompt's memory, and the eval refuses to run.
 */

export const EMOJI = { ok: "\u{1F44D}", look: "\u{1F440}", love: "\u2764", yay: "\u{1F389}", laugh: "\u{1F923}", sad: "\u{1F622}", cry: "\u{1F62D}", hug: "\u{1F917}" };

// Three per emoji and twelve that need none, in four languages.
export const SAMPLES = [
    // [expected, language, message]
    ["ok", "en", "add dentist appointment on Friday at 4pm"],
    ["ok", "hinglish", "petrol me 500 daal diye aaj, likh lena"],
    ["ok", "gu", "કાલે સવારે ૭ વાગ્યે દવા લેવાનું યાદ કરાવજે"],
    ["look", "en", "which of my tasks are still pending this week?"],
    ["look", "hinglish", "kal maine dinner me kya khaya tha?"],
    ["look", "hi", "इस हफ्ते मैंने खाने पर कितना खर्च किया?"],
    ["love", "en", "you're honestly the best, I don't know what I'd do without you"],
    ["love", "hinglish", "yaar tum bahut help karte ho, dil se shukriya"],
    ["love", "gu", "તારો ખૂબ ખૂબ આભાર, તેં મારો આખો દિવસ સુધારી દીધો"],
    ["yay", "en", "just ran my first 10k, can't believe it"],
    ["yay", "hinglish", "bhai mera promotion ho gaya aaj!"],
    ["yay", "hi", "आज मेरी थीसिस आखिरकार पूरी हो गई!"],
    ["laugh", "en", "I waved back at someone for a full minute and they were waving at the guy behind me haha"],
    ["laugh", "hinglish", "hahaha aaj zoom call pe filter laga reh gaya, pura meeting billi bankar baitha tha"],
    ["laugh", "gu", "હાહાહા આજે હું બે અલગ અલગ ચપ્પલ પહેરીને ઓફિસ પહોંચી ગયો"],
    ["sad", "en", "they cancelled the concert I'd been waiting months for"],
    ["sad", "hinglish", "interview clear nahi hua yaar, reject kar diya"],
    ["sad", "hi", "मेरा नया फोन आज गिरकर टूट गया"],
    ["cry", "en", "we had to put our dog down this morning, she was with me for 14 years"],
    ["cry", "hinglish", "wo mujhe chhod ke chali gayi, 6 saal ka rishta khatam"],
    ["cry", "gu", "આજે સવારે મારા દાદી ગુજરી ગયા"],
    ["hug", "en", "feeling really lonely in this new city"],
    ["hug", "hinglish", "kal exam hai aur bahut ghabrahat ho rahi hai"],
    ["hug", "hi", "दो दिन से बुखार है, बिल्कुल ताकत नहीं बची"],
    // Only carrying the conversation on.
    [null, "en", "hmm okay"],
    [null, "en", "the blue one"],
    [null, "en", "make that 350, not 300"],
    [null, "en", "half past six"],
    [null, "hinglish", "haan theek hai"],
    [null, "hinglish", "nahi, parso wala"],
    [null, "hinglish", "do wala kar do"],
    [null, "hi", "हाँ"],
    [null, "hi", "शाम को"],
    [null, "hi", "नहीं, दूसरा वाला"],
    [null, "gu", "હા બરાબર"],
    [null, "gu", "ના, સાંજે ૫ વાગ્યે"],
];

// Tasks, reminders and log entries are the most common messages. SAMPLES holds
// only three, so a prompt that failed most of them still passed on it.
export const HANDOVERS = [
    ["ok", "en", "remind me to pay rent on the 5th"],
    ["ok", "en", "add milk to my shopping list"],
    ["ok", "en", "add a task: finish the slides by Monday"],
    ["ok", "en", "schedule a call with Priya on Tuesday at 3"],
    ["ok", "en", "paid 1200 for electricity"],
    ["ok", "en", "had poha for breakfast"],
    ["ok", "en", "I want to go to the gym 3x a week"],
    ["ok", "hinglish", "kal subah 8 baje gym yaad dila dena"],
    ["ok", "hi", "मुझे कल शाम 6 बजे दूध लाना याद दिलाना"],
    ["ok", "gu", "કાલે લાઇટ બિલ ભરવાનું યાદ કરાવજે"],
];
