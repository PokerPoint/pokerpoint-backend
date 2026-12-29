/** Kept in step with limits in src/lib/config.ts in pokerpoint-frontend. */
export const LIMITS = {
    name: 40,
    roomName: 80,
    ticket: 300,
    card: 12,
    cards: 30,
    jql: 2000,
};

// Control characters, and the ones that reverse the direction of the text around them.
const UNPRINTABLE = /[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu;

/** Turns anything a client sent into a plain, trimmed string of a sensible length. */
export function cleanText(value: unknown, maxLength: number): string {
    if (typeof value !== "string") return "";
    return value.replace(UNPRINTABLE, " ").trim().slice(0, maxLength).trim();
}

/** Room and user ids are UUIDs that we or the browser generate. */
export function isId(value: unknown): value is string {
    return typeof value === "string" && /^[\w-]{1,64}$/.test(value);
}
