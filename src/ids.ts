// Entity ids are `{prefix}_` plus a ULID (26 Crockford base32 characters, no I L O U). Every id an
// agent hands us goes through `isEntityId` before it becomes part of a URL path.

export type EntityPrefix =
  'co' | 'pj' | 'tk' | 'fl' | 'bt' | 'ms' | 'ev' | 'pg' | 'bk' | 'th' | 'fd';

const ULID = '[0-9A-HJKMNP-TV-Z]{26}';
const PATTERNS = new Map<EntityPrefix, RegExp>();

export function isEntityId(prefix: EntityPrefix, s: unknown): s is string {
  if (typeof s !== 'string') return false;
  let re = PATTERNS.get(prefix);
  if (!re) {
    re = new RegExp(`^${prefix}_${ULID}$`);
    PATTERNS.set(prefix, re);
  }
  return re.test(s);
}

/** A ticket's display id, `{ProjectKey}-{Number}` (`API-12`); the key as the server's `PROJECT_KEY_RE`. */
const DISPLAY_ID = /^[A-Z][A-Z0-9]{1,9}-[0-9]{1,10}$/;

export const isDisplayId = (s: string): boolean => DISPLAY_ID.test(s);

/**
 * `s` when it has the shape of a display id, else `?`. A display id comes from the server and is
 * shown in the run prompt, the local log and desktop notifications: nothing else reaches them.
 */
export const shownDisplayId = (s: string): string => (isDisplayId(s) ? s : '?');
