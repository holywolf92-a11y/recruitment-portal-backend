import { toCnicDigits, toPassportNumber } from './identityNumbers';

/** The AI sometimes returns its own instructions ("string or null (the candidate's …)") as the value. */
const INSTRUCTION_TEXT = /^string\s*$|^string( or null)?\s*\(|^string or null\b/i;
const NULL_TEXT = /^(null|undefined|none|missing|not provided|n\/?a)$/i;

function cleanText(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cleanText).filter((v) => v !== null);
  if (typeof value !== 'string') return value;
  const text = value.trim();
  return INSTRUCTION_TEXT.test(text) || NULL_TEXT.test(text) ? null : value;
}

/** For a scan it cannot read, the AI invents a whole person: John Doe, 123-456-7890, A123456789. */
export function isInventedPerson(candidate: Record<string, any> | null | undefined): boolean {
  return /^(john|jane)\s+(doe|smith)$/i.test(String(candidate?.full_name ?? candidate?.name ?? '').trim());
}

/**
 * Removes values the AI reader made up, so they can never be saved or used to find "the same
 * person". An invented person is emptied completely: the CV then goes to Needs Review instead of
 * joining the profile where every unreadable CV used to end up.
 */
export function cleanParsedCandidate<T extends Record<string, any>>(candidate: T | null | undefined): T {
  if (!candidate) return {} as T;
  if (isInventedPerson(candidate)) {
    return (candidate.raw_text ? { raw_text: candidate.raw_text } : {}) as unknown as T;
  }
  const out: Record<string, any> = {};
  for (const [field, value] of Object.entries(candidate)) out[field] = field === 'raw_text' ? value : cleanText(value);
  for (const field of ['passport', 'passport_no']) if (typeof out[field] === 'string') out[field] = toPassportNumber(out[field]);
  if (typeof out.cnic === 'string' && out.cnic.replace(/\D/g, '').length === 13) out.cnic = toCnicDigits(out.cnic) ? out.cnic : null;
  if (String(out.phone ?? '').replace(/\D/g, '') === '1234567890') out.phone = null;
  if (/@example\.(com|org|net)$/i.test(String(out.email ?? '').trim())) out.email = null;
  return out as T;
}
