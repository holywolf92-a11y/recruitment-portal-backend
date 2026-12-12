/**
 * "Is this person already registered?" — asked just before a new candidate profile is created.
 *
 * Why it exists (client complaint, 12 Dec 2026: repeated CVs): CNIC / passport are the only fields
 * the database refuses twice, and many CVs and every public application form have neither. The
 * matcher also gives up, and the caller then creates a new profile, whenever two profiles already
 * share a phone, the phone is stored in another format, or the person is not in the first 1,000
 * rows Supabase returns for its name comparison.
 *
 * Rule: the names agree AND one of phone, email or date of birth is the same, with nothing that
 * contradicts it (see isSamePerson). A name on its own never counts.
 */
import { supabaseAdminClient } from '../config/database';
import { createLogger } from '../utils/errorHandling';
import { toPassportNumber } from '../utils/identityNumbers';
import { CandidateMatcher } from './candidateMatcher';

const logger = createLogger('SamePersonProfile');

export interface PersonDetails {
  name?: string | null;
  phone?: string | null;
  email?: string | null;
  fatherName?: string | null;
  dateOfBirth?: string | null;
  cnic?: string | null;
  passport?: string | null;
}

export interface ProfileRow {
  id: string;
  name: string | null;
  father_name: string | null;
  phone: string | null;
  email: string | null;
  date_of_birth: string | null;
  cnic_normalized: string | null;
  passport_normalized: string | null;
  user_id: string | null;
  created_at: string;
}

export type SameBy = 'phone' | 'email' | 'date_of_birth';

const PROFILE_COLUMNS =
  'id, name, father_name, phone, email, date_of_birth, cnic_normalized, passport_normalized, user_id, created_at';

const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '');

/** Last 9 digits: the same number however it was typed (0300…, 92300…, +92 300…). */
export function phoneKey(phone: string | null | undefined): string | null {
  const d = digits(phone);
  return d.length >= 9 ? d.slice(-9) : null;
}

function emailKey(email: string | null | undefined): string | null {
  const e = String(email ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return null;
  return CandidateMatcher.isGovernmentEmail(e) ? null : e;
}

function cnicKey(cnic: string | null | undefined): string | null {
  const d = digits(cnic);
  return d.length === 13 ? d : null;
}

/** Names written by forms, tests or the CV reader when the real name is missing. */
const PLACEHOLDER_NAME =
  /^(unknown|candidate( name)?|full name|your name|name|n\/?a|none|null|undefined|(john|jane) (doe|smith)|whatsapp document .*|string( .*)?)$|\btest\b/i;

export function isPlaceholderName(name: string | null | undefined): boolean {
  return PLACEHOLDER_NAME.test(String(name ?? '').trim().replace(/\s+/g, ' '));
}

/**
 * A profile that collected other people's CVs: an invented name (every unreadable scan became "John
 * Doe"), or a word such as "AVAILABLE" saved as its passport number. A file on it says nothing
 * about who sent it.
 */
export function holdsOtherPeople(profile: { name?: string | null; passport_normalized?: string | null }): boolean {
  return isPlaceholderName(profile.name) || (!!profile.passport_normalized && !toPassportNumber(profile.passport_normalized));
}

/** A profile built from a person the AI invented. Its phone, email and numbers are made up too, so nobody may be matched to it. */
export function isInventedProfile(profile: { name?: string | null }): boolean {
  return /^(john|jane)\s+(doe|smith)$|^string\s*\(/i.test(String(profile.name ?? '').trim());
}

/**
 * The profile a file joins because another file from the same email or message is already on it.
 * Agents send several people's CVs in one email, so a CV that names its owner only joins a profile
 * with that name, or a nameless profile when it is the only CV in the message. A file without a
 * name (a scan, a certificate) joins as before.
 */
export function pickSiblingProfile<T extends { name?: string | null; passport_normalized?: string | null }>(
  name: string | null | undefined,
  profiles: T[],
  onlyCvInMessage = false
): T | null {
  const usable = profiles.filter((p) => !isInventedProfile(p));
  if (!name || isPlaceholderName(name)) return usable.find((p) => !holdsOtherPeople(p)) ?? usable[0] ?? null;
  return (
    usable.find((p) => !!p.name && !isPlaceholderName(p.name) && CandidateMatcher.namesAgree(name, p.name)) ??
    (onlyCvInMessage ? usable.find((p) => isPlaceholderName(p.name)) : undefined) ??
    null
  );
}

/** Same length and at most two characters apart: one ID number read twice, once slightly wrong. */
function misreadOfSame(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let wrong = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) wrong++;
  return wrong <= 2;
}

/**
 * Which detail shows that this profile belongs to the same person, or null when it does not.
 * Checked against all 8,850 live profiles on 12 Dec 2026: wherever name and birth date agreed and
 * both ID card numbers were known, the numbers were 1-2 digits apart (a misread), never different.
 */
export function isSamePerson(person: PersonDetails, row: ProfileRow): SameBy | null {
  if (!person.name || !row.name || !CandidateMatcher.namesAgree(person.name, row.name)) return null;
  if (isPlaceholderName(person.name) || isPlaceholderName(row.name)) return null;

  const cnicA = cnicKey(person.cnic);
  const cnicB = cnicKey(row.cnic_normalized);
  if (cnicA && cnicB && !misreadOfSame(cnicA, cnicB)) return null;

  const dobA = CandidateMatcher.toIsoDate(person.dateOfBirth);
  const dobB = CandidateMatcher.toIsoDate(row.date_of_birth);
  const dobDiffers = !!dobA && !!dobB && dobA !== dobB;
  const fatherDiffers =
    !!person.fatherName && !!row.father_name && !CandidateMatcher.namesAgree(person.fatherName, row.father_name);

  // Two people can share a name and an agent's or family phone; they will not also share these.
  if (!(dobDiffers && fatherDiffers)) {
    const phoneA = phoneKey(person.phone);
    if (phoneA && phoneA === phoneKey(row.phone)) return 'phone';
    const emailA = emailKey(person.email);
    if (emailA && emailA === emailKey(row.email)) return 'email';
  }

  // Weaker than a phone or email, so it needs a full name and no disagreement about the father.
  // When a father's name is missing, a different passport or the common 1 January date rules it out.
  if (!dobA || dobA !== dobB || fatherDiffers) return null;
  if (!CandidateMatcher.isFullName(person.name) || !CandidateMatcher.isFullName(row.name)) return null;
  if (!person.fatherName || !row.father_name) {
    const passportA = String(person.passport ?? '').trim().toUpperCase();
    const passportB = String(row.passport_normalized ?? '').trim().toUpperCase();
    if (passportA && passportB && !misreadOfSame(passportA, passportB)) return null;
    if (dobA.endsWith('-01-01')) return null;
  }
  return 'date_of_birth';
}

/** Name words that tell people apart: not titles, not very common family names, not initials. */
function nameWords(name: string | null | undefined): string[] {
  return String(name ?? '')
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((w) => w.length >= 3 && CandidateMatcher.isFullName(`mr ${w}`));
}

/** A name in Latin letters without digits: only those can be shown to differ. */
function comparableName(name: string | null | undefined): boolean {
  return /[a-z]{2}/i.test(String(name ?? '')) && !/\d/.test(String(name));
}

/** 1995-10-04 -> 1995-04-10: the same birthday written the American way. */
function swapDayAndMonth(iso: string): string {
  return iso.replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$1-$3-$2');
}

/**
 * The profile shares this person's email or phone but clearly belongs to somebody else. Friends,
 * families and agents use one address for several people, and the second person's CV was put on the
 * first one's profile (found 12 Dec 2026). A different name alone is not enough, because CVs get
 * misread: an ID card number, birth date or father's name must disagree as well, and two of them
 * when the names still share a word.
 */
export function isDifferentPerson(person: PersonDetails, row: Omit<ProfileRow, 'id' | 'user_id' | 'created_at'>): boolean {
  // Without a name in the CV, a separate profile would only add another "Unknown"; a user name
  // ("ach731325") or a name in another script cannot be compared.
  if (!comparableName(person.name) || isPlaceholderName(person.name)) return false;
  if (row.name && !isPlaceholderName(row.name) && !comparableName(row.name)) return false;
  const named = !!row.name && !isPlaceholderName(row.name);
  if (named && CandidateMatcher.namesAgree(person.name, row.name)) return false;

  const spelledAlike = (x?: string | null, y?: string | null) => CandidateMatcher.soundsLikeSameName(String(x ?? ''), String(y ?? '')); // Waheed / Wahid
  const cnicA = cnicKey(person.cnic);
  const cnicB = cnicKey(row.cnic_normalized);
  if (cnicA && cnicA === cnicB && !named) return false;
  const dobA = CandidateMatcher.toIsoDate(person.dateOfBirth);
  const dobB = CandidateMatcher.toIsoDate(row.date_of_birth);
  const differences = [
    !!cnicA && !!cnicB && !misreadOfSame(cnicA, cnicB),
    !!dobA && !!dobB && dobA !== dobB && dobA !== swapDayAndMonth(dobB),
    comparableName(person.fatherName) && comparableName(row.father_name) && !CandidateMatcher.namesAgree(person.fatherName, row.father_name) && !spelledAlike(person.fatherName, row.father_name),
  ].filter(Boolean).length;

  const theirs = new Set(nameWords(row.name));
  const shareAWord = named && (spelledAlike(person.name, row.name) || nameWords(person.name).some((w) => theirs.has(w)));
  return differences >= (shareAWord ? 2 : 1);
}

/** isDifferentPerson for a profile id. A failed lookup answers no, which keeps the match as it was. */
export async function profileIsSomeoneElse(candidateId: string, person: PersonDetails): Promise<boolean> {
  const { data, error } = await supabaseAdminClient()
    .from('candidates')
    .select('name, father_name, phone, email, date_of_birth, cnic_normalized, passport_normalized')
    .eq('id', candidateId)
    .maybeSingle();
  if (error || !data) return false;
  const different = isDifferentPerson(person, data as ProfileRow);
  if (different) logger.info('Same contact or a similar name, but a different person', { candidateId });
  return different;
}

/** With several matching profiles, the one to keep adding to: has a login, then an ID number, then the oldest. */
export function pickBestProfile(rows: ProfileRow[]): ProfileRow | null {
  const score = (r: ProfileRow) => (r.user_id ? 2 : 0) + (r.cnic_normalized || r.passport_normalized ? 1 : 0);
  return [...rows].sort((a, b) => score(b) - score(a) || String(a.created_at).localeCompare(String(b.created_at)))[0] ?? null;
}

/** Profiles that share the phone, email or date of birth: a few rows, never the whole table. */
async function loadPossibleProfiles(person: PersonDetails): Promise<ProfileRow[]> {
  const db = supabaseAdminClient();
  const base = () => db.from('candidates').select(PROFILE_COLUMNS).neq('status', 'Deleted').limit(1000);
  const queries: PromiseLike<{ data: any; error: any }>[] = [];

  const phone = phoneKey(person.phone);
  if (phone) queries.push(base().like('phone', `%${phone.slice(-4)}`));
  const email = emailKey(person.email);
  if (email) queries.push(base().ilike('email', email.replace(/[\\%_]/g, (c) => `\\${c}`)));
  const dob = CandidateMatcher.toIsoDate(person.dateOfBirth);
  if (dob) queries.push(base().eq('date_of_birth', dob));

  const rows = new Map<string, ProfileRow>();
  for (const { data, error } of await Promise.all(queries)) {
    if (error) throw new Error(error.message);
    for (const row of data || []) rows.set(row.id, row as ProfileRow);
  }
  return [...rows.values()];
}

/** The profile this person already has, or null. A failed lookup returns null: registering must still work. */
export async function findSamePersonProfile(
  person: PersonDetails,
  load: (person: PersonDetails) => Promise<ProfileRow[]> = loadPossibleProfiles
): Promise<{ id: string; by: SameBy; row: ProfileRow } | null> {
  if (!person.name || !String(person.name).trim()) return null;
  try {
    const matches = (await load(person)).filter((row) => isSamePerson(person, row));
    const row = pickBestProfile(matches);
    if (!row) return null;
    const by = isSamePerson(person, row) as SameBy;
    logger.info('Person already has a profile', { candidateId: row.id, by, matchingProfiles: matches.length });
    return { id: row.id, by, row };
  } catch (err) {
    logger.error('Same-person lookup failed; continuing without it', err);
    return null;
  }
}
