import { isEmptyOrPlaceholderValue } from './candidateFieldFormat';
import { toCnicDigits, toPassportNumber } from './identityNumbers';

type Profile = Record<string, any>;

/** Columns merge_candidates_atomic() accepts. */
const DETAIL_FIELDS = [
  'father_name', 'date_of_birth', 'cnic_normalized', 'passport_normalized', 'passport_expiry',
  'nationality', 'gender', 'marital_status', 'address', 'phone', 'email', 'position',
  'experience_years', 'country_of_interest', 'education', 'skills', 'languages', 'certifications',
  'previous_employment', 'professional_summary',
];
/** The three columns describe one photo, so they move together or not at all. */
const PHOTO_FIELDS = ['profile_photo_url', 'profile_photo_bucket', 'profile_photo_path'];
/** Columns the database function does not know; written right after it. */
const EXTRA_FIELDS = [
  'religion', 'salary_expectation', 'date_available', 'medical_expiry', 'license', 'gcc_years',
  'internships', 'youtube_link', 'partner_id', 'partner_name',
];
/** Values that may exist on one profile only, so the removed profile has to let go of them first. */
export const UNIQUE_FIELDS = ['email', 'cnic_normalized', 'passport_normalized', 'gmail_thread_id'];
const RECEIVED_FLAGS = [
  'cv_received', 'passport_received', 'cnic_received', 'degree_received', 'medical_received',
  'visa_received', 'photo_received', 'certificate_received', 'driving_license_received',
  'police_character_received',
];

function isMissing(field: string, value: unknown): boolean {
  if (field === 'passport_normalized') return !toPassportNumber(value as string);
  if (field === 'cnic_normalized') return !toCnicDigits(value as string);
  return isEmptyOrPlaceholderValue(value) || value === '[]' || value === '{}';
}

/** What the kept profile takes over from the removed one: only details it does not have itself. */
export function planMergeFields(winner: Profile, loser: Profile): { updates: Profile; extras: Profile } {
  const updates: Profile = {};
  for (const field of DETAIL_FIELDS) {
    if (isMissing(field, winner[field]) && !isMissing(field, loser[field])) updates[field] = loser[field];
  }
  if (PHOTO_FIELDS.every((f) => isMissing(f, winner[f])) && !isMissing('profile_photo_url', loser.profile_photo_url)) {
    for (const f of PHOTO_FIELDS) if (loser[f]) updates[f] = loser[f];
  }

  const extras: Profile = {};
  for (const field of EXTRA_FIELDS) {
    if (isMissing(field, winner[field]) && !isMissing(field, loser[field])) extras[field] = loser[field];
  }
  if (!winner.gmail_thread_id && loser.gmail_thread_id) {
    for (const f of ['gmail_thread_id', 'gmail_from_email', 'gmail_last_message_id', 'gmail_last_subject']) {
      if (loser[f]) extras[f] = loser[f];
    }
  }
  for (const flag of RECEIVED_FLAGS) {
    if (!winner[flag] && loser[flag]) {
      extras[flag] = true;
      if (loser[`${flag}_at`]) extras[`${flag}_at`] = loser[`${flag}_at`];
    }
  }
  // Keep where each detail came from, so a detail typed in by staff stays protected.
  const sources = { ...(winner.field_sources || {}) };
  let sourcesChanged = false;
  for (const field of [...Object.keys(updates), ...Object.keys(extras)]) {
    if (loser.field_sources?.[field]) { sources[field] = loser.field_sources[field]; sourcesChanged = true; }
  }
  if (sourcesChanged) extras.field_sources = sources;

  return { updates, extras };
}
