/**
 * FACTS the assistant may state (proposal section 14, "Knowledge entries").
 *
 * Built-in entries below are the starting set. A row in wa_knowledge with the same fact_key
 * replaces the built-in one (newest version wins), so an admin can change a fact without a deploy.
 *
 * Status:
 *  - approved: confirmed by the owner (6 Dec 2026; payment safety, process, GCC medical and
 *    documents on 7 Dec 2026; contact routing, vacancies, age and visa rules on 12 Dec 2026) or
 *    an agreed rule; used in every mode.
 *  - draft: still "owner to confirm"; used only in shadow mode (nothing is sent), so the
 *    shadow drafts show how answers would read. Pilot/live use approved facts only, unless
 *    WHATSAPP_ASSISTANT_DRAFT_FACTS=on.
 */
import { supabaseAdminClient } from '../../config/database';
import { createLogger } from '../../utils/errorHandling';
import { SOCIAL_LINKS } from '../../config/socialLinks';
import { AGE_LIMITS, ageLimitText } from './ageRules';
import {
  answerExamples,
  CV_EMAIL,
  CV_WHATSAPP,
  EMPLOYER_PHONE,
  LICENCE_LINE,
  MAIN_WHATSAPP,
  OFFICE_ADDRESS,
  OFFICE_DIRECTIONS,
  OFFICE_LANDLINE,
  OFFICE_MAP_URL,
  SAUDI_SERVICES_PHONE,
  TAGLINE,
  VACANCY_CHANNEL_URL,
  WEBSITE,
} from './contactRouting';

const logger = createLogger('WaKnowledge');

export type FactStatus = 'approved' | 'draft';

export interface Fact {
  key: string;
  label: string;
  body: string;
  status: FactStatus;
  source: 'built_in' | 'wa_knowledge';
}

export const BUILT_IN_FACTS: Fact[] = [
  {
    key: 'fee_policy',
    label: 'FEES AND OFFICE INFORMATION',
    body: `Expenses, fees, costs, charges and other office information: office landline ${OFFICE_LANDLINE}, calls Monday to Saturday, 9am to 6pm. Never state any amount. ${answerExamples('fees')}`,
    status: 'approved',
    source: 'built_in',
  },
  {
    key: 'payment_safety',
    label: 'PAYMENT SAFETY',
    body: `Never pay anyone on WhatsApp or into a personal account. Speak to the office (${OFFICE_LANDLINE}) before paying anything.`,
    status: 'approved',
    source: 'built_in',
  },
  {
    key: 'employer_contact',
    label: 'EMPLOYER CONTACT',
    body: `Employers who need manpower for abroad: ${EMPLOYER_PHONE}. Employers only: never give this number to a job seeker, candidate, agency or partner. ${answerExamples('employer')}`,
    status: 'approved',
    source: 'built_in',
  },
  {
    key: 'saudi_services',
    label: 'SAUDI SERVICES',
    body: `Saudi visa stamping, work visa processing and family visit: ${SAUDI_SERVICES_PHONE} (Saudi services line). ${answerExamples('saudi_services')}`,
    status: 'approved',
    source: 'built_in',
  },
  {
    key: 'cv_contact',
    label: 'WHERE TO SEND THE CV',
    body: `On WhatsApp: right here in this chat, ${CV_WHATSAPP} (the CV number). By email: ${CV_EMAIL}. CV and passport go together in ONE PDF or Word file (.doc or .docx). Only these types are allowed: no photos, no other file types, no typed details. How to make the file: scan the CV and the passport into one PDF with a free scanner app on the phone (for example Google Drive), or any computer / composing shop can make it. ${answerExamples('cv_whatsapp')}`,
    status: 'approved',
    source: 'built_in',
  },
  {
    key: 'general_contact',
    label: 'GENERAL CONTACT',
    body: `Main WhatsApp and mobile number, for general contact: ${MAIN_WHATSAPP}. Website: ${WEBSITE}. ${answerExamples('general')}`,
    status: 'approved',
    source: 'built_in',
  },
  {
    key: 'office',
    label: 'OFFICE ADDRESS AND HOURS',
    body: `Address: ${OFFICE_ADDRESS}. ${answerExamples('address')} Hours: Monday to Saturday, 9am to 6pm (Pakistan time), closed on Sunday. This chat answers at any time; phone calls only in office hours. ${answerExamples('hours')} Falisha has no other office. Only if they ask for directions or a map: ${OFFICE_DIRECTIONS}, ${OFFICE_MAP_URL}`,
    status: 'approved',
    source: 'built_in',
  },
  {
    key: 'vacancies',
    label: 'VACANCIES',
    body: `Job seekers and candidates who ask for a job, vacancies or openings get the WhatsApp channel link: ${VACANCY_CHANNEL_URL} . Candidates only: never send it to an employer.`,
    status: 'approved',
    source: 'built_in',
  },
  {
    key: 'social_links',
    label: 'SOCIAL LINKS',
    body: `Falisha's other pages (share only when asked): Facebook ${SOCIAL_LINKS.facebook} ; Instagram ${SOCIAL_LINKS.instagram} ; TikTok ${SOCIAL_LINKS.tiktok} ; YouTube ${SOCIAL_LINKS.youtube} ; LinkedIn ${SOCIAL_LINKS.linkedin}`,
    status: 'approved',
    source: 'built_in',
  },
  {
    key: 'visa_age_limit',
    label: 'VISA AGE LIMIT',
    body: `All countries except Saudi Arabia: ${AGE_LIMITS.other.min} to ${AGE_LIMITS.other.max} years. Saudi Arabia: ${AGE_LIMITS.saudi.min} to ${AGE_LIMITS.saudi.max} years. The first and last year are included (say so only if they ask). Say only the limit for the country they ask about, like: "${ageLimitText(['saudi'], 'english')}" | "${ageLimitText(['saudi'], 'roman_urdu')}" | "${ageLimitText(['saudi'], 'urdu')}" No country named: "${ageLimitText(['other', 'saudi'], 'english')}"`,
    status: 'approved',
    source: 'built_in',
  },
  {
    key: 'visit_visa',
    label: 'VISIT VISA',
    body: `No work is allowed on a visit visa. ${answerExamples('visit_visa')}`,
    status: 'approved',
    source: 'built_in',
  },
  {
    key: 'outside_visa',
    label: 'VISA FROM ANOTHER AGENT',
    body: `Falisha cannot check or confirm a visa taken outside Falisha. ${answerExamples('outside_visa')}`,
    status: 'approved',
    source: 'built_in',
  },
  {
    key: 'licence',
    label: 'LICENCE',
    body: `Falisha Manpower Enterprises: ${LICENCE_LINE} Tagline: ${TAGLINE} Use this when they ask whether Falisha is licensed, registered or genuine, or ask for the licence number.`,
    status: 'approved',
    source: 'built_in',
  },
  {
    key: 'process',
    label: 'PROCESS',
    body: 'Process for job seekers: register and send CV -> the team matches you to an open job -> employer interview or trade test -> selection -> medical, visa and protector -> travel. How long each step takes depends on the employer and country; the team confirms it for each case.',
    status: 'approved',
    source: 'built_in',
  },
  {
    key: 'gcc_medical',
    label: 'GCC MEDICAL',
    body: 'For Saudi Arabia, UAE, Qatar, Kuwait, Oman and Bahrain the pre-departure medical is done at a GAMCA-approved medical centre, booked through the official Wafid system, only when the office says so after selection.',
    status: 'approved',
    source: 'built_in',
  },
  {
    key: 'documents',
    label: 'DOCUMENTS',
    body: 'Documents usually needed: passport (valid for at least 6 months), CNIC, CV, educational or trade certificates, driving licence for drivers, police character certificate.',
    status: 'approved',
    source: 'built_in',
  },
];

const CACHE_MS = 5 * 60_000;
let cache: { at: number; rows: Fact[] } | null = null;

async function knowledgeRows(): Promise<Fact[]> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.rows;
  let rows: Fact[] = [];
  try {
    const { data, error } = await supabaseAdminClient()
      .from('wa_knowledge')
      .select('fact_key,body,status,version')
      .in('status', ['approved', 'draft'])
      .order('version', { ascending: false });
    if (error) throw error;
    const seen = new Set<string>();
    for (const row of (data ?? []) as Array<{ fact_key: string; body: string; status: FactStatus }>) {
      if (seen.has(row.fact_key)) continue; // newest version per key
      seen.add(row.fact_key);
      rows.push({
        key: row.fact_key,
        label: row.fact_key.replace(/_/g, ' ').toUpperCase(),
        body: row.body,
        status: row.status,
        source: 'wa_knowledge',
      });
    }
  } catch (err) {
    logger.warn('Could not read wa_knowledge; using built-in facts', { err: err instanceof Error ? err.message : String(err) });
    rows = [];
  }
  cache = { at: Date.now(), rows };
  return rows;
}

/** Built-in facts with wa_knowledge rows laid over them. */
export function mergeFacts(builtIn: Fact[], overrides: Fact[]): Fact[] {
  const byKey = new Map(builtIn.map((f) => [f.key, f]));
  for (const row of overrides) {
    const base = byKey.get(row.key);
    byKey.set(row.key, { ...row, label: base?.label ?? row.label });
  }
  return [...byKey.values()];
}

export function factsForMode(all: Fact[], mode: string): Fact[] {
  const allowDrafts = mode === 'shadow' || String(process.env.WHATSAPP_ASSISTANT_DRAFT_FACTS || '').toLowerCase() === 'on';
  return all.filter((f) => f.status === 'approved' || allowDrafts);
}

export async function loadFacts(mode: string): Promise<Fact[]> {
  return factsForMode(mergeFacts(BUILT_IN_FACTS, await knowledgeRows()), mode);
}

export function factsText(facts: Fact[]): string {
  return facts.map((f) => `[${f.label}] ${f.body}`).join('\n');
}
