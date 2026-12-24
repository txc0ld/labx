/** A failure in words for the person it happens to. Every other error is too technical to show. */
export class Trouble extends Error {}

/** What a person reads when something failed. */
export const words = (error: unknown) => (error instanceof Trouble ? error.message : "That didn't work. Try again.");
