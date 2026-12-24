/** The longest text to an agent or on an issue that the page sends and the server takes. */
export const WORDS = 8000;
/** How many characters a text is over a limit, without the space around it that is not sent. */
export const over = (text: string, limit = WORDS) => Math.max(0, text.trim().length - limit);
