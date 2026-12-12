/**
 * Who a WhatsApp contact is: job seeker, registered candidate, employer, agency, partner…
 * Stored on whatsapp_conversations (migration 047) and used by the inbox's Employers and
 * Agencies filters. A stronger source is never overwritten by a weaker one:
 * staff > record (a lead, application or candidate) > ai > rule (keyword signal).
 */
import { supabaseAdminClient } from '../../config/database';
import { createLogger } from '../../utils/errorHandling';

const logger = createLogger('WaContactType');

export const CONTACT_TYPES = ['job_seeker', 'candidate', 'employer', 'agency', 'partner', 'staff', 'other', 'unknown'] as const;
export type ContactType = (typeof CONTACT_TYPES)[number];
export type ContactTypeSource = 'none' | 'rule' | 'ai' | 'record' | 'staff';

const SOURCE_STRENGTH: Record<ContactTypeSource, number> = { none: 0, rule: 1, ai: 2, record: 3, staff: 4 };

export function isContactType(value: unknown): value is ContactType {
  return typeof value === 'string' && (CONTACT_TYPES as readonly string[]).includes(value);
}

/** partner_applications.partner_type is free text ("Recruitment agency", "Overseas agent", "Friend"…). */
export function contactTypeForPartnerType(partnerType: string | null | undefined): 'agency' | 'partner' {
  return /agen|agrnt|recruit|\boep\b|overseas/i.test(String(partnerType || '')) ? 'agency' : 'partner';
}

const TRADES =
  'workers?|staff|labou?rs?|labou?rers?|employees|manpower|electricians?|plumbers?|drivers?|welders?|masons?|carpenters?|helpers?|technicians?|engineers?|nurses?|cleaners?|cooks?|chefs?|waiters?|operators?|mechanics?|painters?|guards?|foremen|foreman|fitters?|riggers?|scaffolders?|steel fixers?|tile fixers?|duct men|accountants?|salesm[ae]n|cashiers?|baristas?|housekeepers?';

const EMPLOYER_SIGNALS: RegExp[] = [
  new RegExp(`\\b(we|i|our company|our client)\\s+(need|needs|require|requires|want|are looking for|am looking for|are hiring|have a requirement for|have requirement for)\\s+(\\d{1,4}\\s+)?([a-z]+\\s+){0,3}(${TRADES})\\b`, 'i'),
  new RegExp(`\\b(requirement|demand|vacancy|vacancies)\\s+(of|for)\\s+\\d{1,4}\\s+([a-z]+\\s+){0,2}(${TRADES})\\b`, 'i'),
  /\bmanpower\s+(requirement|supply|demand)\b/i,
  // "humein 10 cleaners chahiye", "humein dubai ke liye 10 cleaners chahiye"
  new RegExp(`\\b(hamein|humein|hamain|mujhe|muje)\\s+([a-z]+\\s+){0,4}\\d{1,4}\\s+([a-z]+\\s+){0,2}(${TRADES})\\s+(chahiye|chahye|chaiye|chahiyen|chahiye hain)`, 'i'),
];

const AGENCY_SIGNALS: RegExp[] = [
  /\b(licensed|registered)\s+(oep|overseas employment promoter|recruitment agency|manpower agency)\b/i,
  /\b(we are|i am|i'm|this is)\s+(an?\s+)?(licensed\s+)?(oep|recruitment agency|manpower agency|overseas employment (agency|company|promoter)|recruiting agency|sub.?agent|recruitment company|manpower company)\b/i,
  /\boep\s+(licen[cs]e|no|number)\b/i,
];

/** "What is your OEP number?" / "aapka OEP number kya hai?" asks for Falisha's licence. */
const ASKS_OUR_LICENCE = /\b(your|aap ?ka|ap ?ka|falisha('s| ka)?)\s+(oep|licen[cs]e)\b/i;

/** A cheap first guess from the message text; shown as tentative ("?") until confirmed. */
export function contactTypeSignal(text: string): { type: 'employer' | 'agency'; confidence: number } | null {
  const t = String(text || '');
  if (!t.trim()) return null;
  if (!ASKS_OUR_LICENCE.test(t) && AGENCY_SIGNALS.some((re) => re.test(t))) return { type: 'agency', confidence: 0.7 };
  if (EMPLOYER_SIGNALS.some((re) => re.test(t))) return { type: 'employer', confidence: 0.7 };
  return null;
}

function isMissingColumn(error: any): boolean {
  return /contact_type|column .* does not exist|PGRST204/i.test(`${error?.code ?? ''} ${error?.message ?? ''}`);
}

let pausedUntil = 0;

/**
 * Sets the type unless the chat already has one from a stronger source.
 * Returns true when the stored type changed.
 */
export async function setConversationContactType(params: {
  conversationId: string;
  type: ContactType;
  source: ContactTypeSource;
  confidence?: number | null;
  /** Tentative: show "?" in the inbox until staff or a record confirms it. */
  needsCheck?: boolean;
}): Promise<boolean> {
  if (Date.now() < pausedUntil) return false;
  const db = supabaseAdminClient();
  try {
    const { data: current, error: readError } = await db
      .from('whatsapp_conversations')
      .select('contact_type,contact_type_source')
      .eq('id', params.conversationId)
      .maybeSingle();
    if (readError) {
      if (isMissingColumn(readError)) {
        pausedUntil = Date.now() + 10 * 60_000;
        logger.warn('Contact type columns missing (run migration 047); skipping for 10 minutes');
        return false;
      }
      throw readError;
    }
    const currentSource = ((current as any)?.contact_type_source || 'none') as ContactTypeSource;
    const currentType = (current as any)?.contact_type as string | null;
    if (params.source !== 'staff' && (SOURCE_STRENGTH[currentSource] ?? 0) > SOURCE_STRENGTH[params.source]) return false;
    if (currentType === params.type && currentSource === params.source) return false;

    const { error } = await db
      .from('whatsapp_conversations')
      .update({
        contact_type: params.type,
        contact_type_source: params.source,
        contact_type_confidence: params.confidence ?? null,
        contact_type_check: Boolean(params.needsCheck),
      })
      .eq('id', params.conversationId);
    if (error) throw error;
    return true;
  } catch (err: any) {
    logger.warn('Failed to set conversation contact type (non-fatal)', { err: err?.message || String(err) });
    return false;
  }
}

/** Contact type for a conversation found by phone (bot flows know the phone, not always the id). */
export async function setContactTypeForPhone(phoneNumber: string, type: ContactType, source: ContactTypeSource): Promise<void> {
  try {
    const { data } = await supabaseAdminClient()
      .from('whatsapp_conversations')
      .select('id')
      .eq('phone_number', phoneNumber)
      .maybeSingle();
    if ((data as any)?.id) await setConversationContactType({ conversationId: String((data as any).id), type, source, confidence: 1 });
  } catch {
    /* non-fatal */
  }
}
