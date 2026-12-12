export interface CvEntry {
  id: string;
  candidate_id: string | null;
  linked_candidate_id: string | null;
  sha256: string | null;
  created_at: string;
  document_type?: string | null;
}

export interface RepeatInfo {
  /** How many CV files this person has in the inbox. */
  timesReceived: number;
  firstReceivedAt: string;
  /** The person already had a CV in the inbox when this one came. */
  isRepeat: boolean;
  /** The newest one, which stays in view when staff hide repeats. */
  isLatest: boolean;
  /** An earlier entry is exactly the same file. */
  sameFileAsEarlier: boolean;
}

/** A passport or certificate listed next to the CV is not a second CV. */
const CV_TYPES = new Set(['', 'unknown', 'cv', 'cv_resume', 'resume']);

const personOf = (e: CvEntry) => e.candidate_id || e.linked_candidate_id;
const byTime = (a: CvEntry, b: CvEntry) =>
  new Date(a.created_at).getTime() - new Date(b.created_at).getTime() || a.id.localeCompare(b.id);

/** For every CV entry of a person with more than one, where it stands among their entries. */
export function findCvRepeats(entries: CvEntry[]): Map<string, RepeatInfo> {
  const people = new Map<string, Map<string, CvEntry>>();
  for (const entry of entries) {
    const person = personOf(entry);
    if (!person || !CV_TYPES.has(String(entry.document_type || '').toLowerCase())) continue;
    if (!people.has(person)) people.set(person, new Map());
    people.get(person)!.set(entry.id, entry);
  }

  const out = new Map<string, RepeatInfo>();
  for (const mine of people.values()) {
    if (mine.size < 2) continue;
    const sorted = [...mine.values()].sort(byTime);
    sorted.forEach((entry, i) => {
      out.set(entry.id, {
        timesReceived: sorted.length,
        firstReceivedAt: sorted[0].created_at,
        isRepeat: i > 0,
        isLatest: i === sorted.length - 1,
        sameFileAsEarlier: !!entry.sha256 && sorted.slice(0, i).some((e) => e.sha256 === entry.sha256),
      });
    });
  }
  return out;
}
