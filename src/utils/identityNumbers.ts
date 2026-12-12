/** Sample numbers from the AI reader's own instructions; it copies them when it cannot read a scan. */
const SAMPLE_PASSPORTS = new Set(['AB1234567', 'PA1234567', 'A1234567', 'A123456789', '123456789']);
const SAMPLE_CNICS = new Set(['1234512345671', '1234567890123']);

/**
 * The passport number, or null when the text is not one.
 *
 * Many CVs say "Passport: Available" or "Valid Pakistani passport". Saved as a number, that word
 * matched every later CV with the same word, so those people were attached to the first one's
 * profile and never got their own (found 12 Dec 2026).
 */
export function toPassportNumber(value: string | null | undefined): string | null {
  const text = String(value ?? '').trim().toUpperCase();
  if (text.replace(/\D/g, '').length < 5) return null;
  if (/VALID|EXPIR|ISSUED|YEAR|AVAILABLE|PASSPORT|PROCESS|STRING/.test(text)) return null;
  return SAMPLE_PASSPORTS.has(text.replace(/[^A-Z0-9]/g, '')) ? null : text;
}

/** The 13 digits of a Pakistani CNIC, or null. */
export function toCnicDigits(value: string | null | undefined): string | null {
  const digits = String(value ?? '').replace(/\D/g, '');
  return digits.length === 13 && !SAMPLE_CNICS.has(digits) ? digits : null;
}
