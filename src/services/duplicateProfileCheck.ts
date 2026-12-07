/**
 * CVs whose save was refused because a profile with the same CNIC or passport already exists.
 * Kept free of queue / Redis imports so it can be tested on its own.
 */

function cleanId(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  const t = String(value).trim();
  if (!t || ['missing', 'null', 'undefined', 'n/a', 'na', 'none', 'not provided'].includes(t.toLowerCase())) return undefined;
  return t;
}

export interface DuplicateProfileCheck {
  /** Set only when it is safe to attach the CV to that profile. */
  attachId: string | null;
  /** Why the CV could not join a profile, for the review list (field names only, no personal data). */
  note: {
    reason: 'deleted_profile' | 'several_profiles' | 'identity_conflict' | 'attached' | 'no_duplicate';
    match: string | null;
    candidate_ids: string[];
    conflicting_fields?: string[];
  };
}

/**
 * Owner, 7 Dec 2026: a CV from someone already registered must join their profile, not sit in
 * review because the save was refused as a duplicate (same CNIC or passport). Attach only when it
 * is safe — exactly the matcher's own rule: one active profile, and at most one of name / father's
 * name / date of birth disagreeing. A deleted profile, several profiles or a likely different
 * person stays in review, with the reason and the profile it matched.
 */
export async function checkDuplicateProfileForCv(
  data: Record<string, any>,
  deps: {
    findDuplicates: (cnic?: string, passport?: string) => Promise<any[]>;
    conflictReasons: (criteria: any, existing: any) => string[];
  },
): Promise<DuplicateProfileCheck> {
  const cnic = cleanId(data.cnic);
  const passport = cleanId(data.passport || data.passport_no);
  const duplicates = cnic || passport ? await deps.findDuplicates(cnic, passport).catch(() => []) : [];
  const ids = [...new Set(duplicates.map((d: any) => String(d.id)))];
  const match = duplicates[0]?.matchReason ?? null;
  if (!ids.length) return { attachId: null, note: { reason: 'no_duplicate', match: null, candidate_ids: [] } };
  if (ids.length > 1) return { attachId: null, note: { reason: 'several_profiles', match, candidate_ids: ids } };
  const existing = duplicates[0];
  if (existing.status === 'Deleted') return { attachId: null, note: { reason: 'deleted_profile', match, candidate_ids: ids } };
  const conflicts = deps.conflictReasons(
    { name: data.name, fatherName: data.father_name, dateOfBirth: data.date_of_birth },
    existing,
  );
  const fields = conflicts.map((r) => String(r).split(' ')[0]);
  if (conflicts.length >= 2) return { attachId: null, note: { reason: 'identity_conflict', match, candidate_ids: ids, conflicting_fields: fields } };
  return { attachId: ids[0], note: { reason: 'attached', match, candidate_ids: ids, ...(fields.length ? { conflicting_fields: fields } : {}) } };
}
