/**
 * FACTS the assistant may state (proposal section 14, "Knowledge entries").
 *
 * Built-in entries below are the starting set. A row in wa_knowledge with the same fact_key
 * replaces the built-in one (newest version wins), so an admin can change a fact without a deploy.
 *
 * Status:
 *  - approved: confirmed by the owner (6 Dec 2026; payment safety, process, GCC medical and
 *    documents on 7 Dec 2026) or an agreed rule; used in every mode.
 *  - draft: still "owner to confirm"; used only in shadow mode (nothing is sent), so the
 *    shadow drafts show how answers would read. Pilot/live use approved facts only, unless
 *    WHATSAPP_ASSISTANT_DRAFT_FACTS=on.
 */
import { supabaseAdminClient } from '../../config/database';
import { createLogger } from '../../utils/errorHandling';
import { SOCIAL_LINKS } from '../../config/socialLinks';
import { EMPLOYER_CONTACT_NAME, EMPLOYER_CONTACT_PHONE, OFFICE_ADDRESS, OFFICE_MAP_URL } from './messages';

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
    label: 'FEE POLICY',
    body: 'Fees depend on the job category. Only the Falisha team can confirm the exact amount for a specific job, so never state any amount; hand the question to the team.',
    status: 'approved',
    source: 'built_in',
  },
  {
    key: 'payment_safety',
    label: 'PAYMENT SAFETY',
    body: 'Never pay anyone on WhatsApp or into a personal account. Speak to the office before paying anything.',
    status: 'approved',
    source: 'built_in',
  },
  {
    key: 'employer_contact',
    label: 'EMPLOYER CONTACT',
    body: `Employers: ${EMPLOYER_CONTACT_NAME}, business development, direct phone ${EMPLOYER_CONTACT_PHONE}.`,
    status: 'approved',
    source: 'built_in',
  },
  {
    key: 'general_contact',
    label: 'GENERAL CONTACT',
    body: 'General help: WhatsApp +92 330 0491387 (this chat). Email cv@falishamanpower.com.',
    status: 'approved',
    source: 'built_in',
  },
  {
    key: 'office',
    label: 'OFFICE',
    body: `Office: ${OFFICE_ADDRESS}. Map: ${OFFICE_MAP_URL}. Office hours: Monday to Saturday, 9am to 6pm (Pakistan time). Closed on Sunday. Falisha has no other office.`,
    status: 'approved',
    source: 'built_in',
  },
  {
    key: 'jobs_link',
    label: 'JOBS LINK',
    body: 'All current job listings: https://falishamanpower.com/jobs',
    status: 'approved',
    source: 'built_in',
  },
  {
    key: 'social_links',
    label: 'SOCIAL LINKS',
    body: `Falisha's pages for daily job updates (share only when asked): WhatsApp channel ${SOCIAL_LINKS.whatsappChannel} ; Facebook ${SOCIAL_LINKS.facebook} ; Instagram ${SOCIAL_LINKS.instagram} ; TikTok ${SOCIAL_LINKS.tiktok} ; YouTube ${SOCIAL_LINKS.youtube} ; LinkedIn ${SOCIAL_LINKS.linkedin}`,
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
