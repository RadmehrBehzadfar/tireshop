/**
 * The password length bounds, and nothing else.
 *
 * Split out of `password.ts` because that module imports `node:crypto`, which
 * makes it server-only — but the sign-up and reset forms need to tell a person
 * how long their password has to be, and a client component cannot import it.
 * Two numbers in their own file is the whole fix; the alternative is the form
 * hardcoding a number that quietly disagrees with the validator one day.
 */

/** Shortest password the register and reset actions accept. */
export const MIN_PASSWORD_LENGTH = 8;

/** Longest accepted, so a megabyte of input cannot pin a core inside scrypt. */
export const MAX_PASSWORD_LENGTH = 200;
