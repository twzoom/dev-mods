/** What a recording is, for the page that makes it and the server that takes it. */
export const RATE = 16_000;
export const MAX_SECONDS = 300;
/** Five minutes are under 10 MB. */
export const MAX_BYTES = 12_000_000;
/** The header of a plain WAV file, with the samples right after it. */
export const HEADER = 44;
export const VOICE = 'audio/wav';
