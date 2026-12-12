/**
 * What the assistant's actions do in live mode (proposal section 15: the AI proposes, code
 * decides). Each action only runs after checkActions() said its prerequisites are there.
 *
 *  save_candidate      new candidate from the chat (name + trade), unless one exists for this
 *                      phone or a CV file is in the chat (the CV reader registers those)
 *  save_employer_lead  new employer lead, or fills in the empty fields of this phone's lead
 *  save_agency_lead    new agency application (partner_applications), or fills in empty fields
 *  send_portal_link    passwordless portal link for an existing partner/employer account
 *
 * Never overwrites what is already on a record; staff edits always win.
 */
import { supabaseAdminClient } from '../../config/database';
import { createLogger } from '../../utils/errorHandling';
import { createCandidate } from '../candidateService';
import { dispatchPortalAccessLink } from '../portalAccessService';
import { phoneOrFilter, samePhone } from './phone';
import { setConversationContactType } from './contactType';
import { notifyStaffAlert } from '../staffPushService';
import type { ActionResult } from './assistantChecks';
import type { ContactCard } from './assistantEngine';
import type { AssistantAction, AssistantFields } from './replySchema';

const logger = createLogger('WaAssistantActions');
const ACTOR_ID = 'whatsapp-bot';
const PORTAL_LINK_REPEAT_MS = 10 * 60_000;
const portalLinkSentAt = new Map<string, number>();

export interface ActionContext {
  conversationId: string;
  /** International digits, as stored on the conversation. */
  phone: string;
  fields: AssistantFields;
  card: ContactCard;
  /** A PDF or Word file was sent in this chat: the CV reader creates the candidate. */
  chatHasCvFile: boolean;
  /** Display name or number, for staff alerts. */
  who: string;
}

export interface ActionOutcome {
  action: AssistantAction;
  status: 'created' | 'updated' | 'unchanged' | 'sent' | 'skipped' | 'failed';
  detail?: string;
}

async function findLatestByPhone(table: string, column: string, select: string, phone: string): Promise<any | null> {
  const filter = phoneOrFilter(column, phone);
  if (!filter) return null;
  const { data, error } = await supabaseAdminClient()
    .from(table)
    .select(`${select}, ${column}`)
    .or(filter)
    .order('created_at', { ascending: false })
    .limit(10);
  if (error) throw error;
  return ((data as any[]) || []).find((row) => samePhone(row?.[column], phone)) ?? null;
}

/** Marks the chat as an employer/agency record and alerts staff, unless the chat already had that type (already alerted). */
async function markNewLead(ctx: ActionContext, type: 'employer' | 'agency', body: string): Promise<void> {
  const { data } = await supabaseAdminClient().from('whatsapp_conversations').select('contact_type').eq('id', ctx.conversationId).maybeSingle();
  const before = ((data as any)?.contact_type ?? null) as string | null;
  await setConversationContactType({ conversationId: ctx.conversationId, type, source: 'record', confidence: 1 });
  if (before !== type) {
    void notifyStaffAlert({ kind: type === 'employer' ? 'new_employer' : 'new_agency', conversationId: ctx.conversationId, who: ctx.who, body: body.slice(0, 160) });
  }
}

const clean = (v: unknown): string | null => {
  const s = typeof v === 'string' ? v.trim() : v == null ? '' : String(v);
  return s ? s : null;
};

/** Only the columns that are empty on the record get the new value. */
function fillEmpty(existing: Record<string, any>, next: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [key, value] of Object.entries(next)) {
    if (value == null || value === '') continue;
    const current = existing[key];
    if (current == null || String(current).trim() === '') out[key] = value;
  }
  return out;
}

function rolesText(fields: AssistantFields): { professions: string | null; quantity: string | null } {
  const roles = (fields.roles || []).filter((r) => clean(r.trade));
  if (!roles.length) return { professions: null, quantity: null };
  const professions = roles.map((r) => (r.quantity ? `${r.quantity} ${r.trade}` : r.trade)).join(', ');
  const total = roles.reduce((sum, r) => sum + (r.quantity || 0), 0);
  return { professions, quantity: total ? String(total) : null };
}

async function saveCandidate(ctx: ActionContext): Promise<ActionOutcome> {
  const action = 'save_candidate' as const;
  if (ctx.card.typeSource === 'record' && ctx.card.type === 'candidate') return { action, status: 'skipped', detail: 'already registered' };
  const db = supabaseAdminClient();
  const existing = await findLatestByPhone('candidates', 'phone', 'id, candidate_code', ctx.phone);
  if (existing) {
    await db.from('whatsapp_conversations').update({ candidate_id: existing.id }).eq('id', ctx.conversationId);
    return { action, status: 'skipped', detail: `already registered (${existing.candidate_code || existing.id})` };
  }
  if (ctx.chatHasCvFile) return { action, status: 'skipped', detail: 'CV file in chat; the CV reader registers them' };

  const f = ctx.fields;
  const name = clean(f.full_name) || clean(ctx.card.fields.name);
  const trade = clean(f.trade) || clean(ctx.card.fields.trade);
  if (!name || !trade) return { action, status: 'skipped', detail: 'needs name and trade' };
  const created = await createCandidate(
    {
      name,
      position: trade,
      phone: ctx.phone,
      experience_years: typeof f.experience_years === 'number' ? f.experience_years : undefined,
      country_of_interest: clean((f.preferred_countries || []).join(', ')) || undefined,
      address: clean(f.current_city) || undefined,
      source: 'WhatsApp',
      auto_extracted: false,
      needs_review: true,
      cv_received: false,
    },
    ACTOR_ID,
  );
  const id = (created as any)?.id ?? null;
  if (id) await db.from('whatsapp_conversations').update({ candidate_id: id }).eq('id', ctx.conversationId);
  await setConversationContactType({ conversationId: ctx.conversationId, type: 'candidate', source: 'record', confidence: 1 });
  return { action, status: 'created', detail: (created as any)?.candidate_code || id || undefined };
}

async function saveEmployerLead(ctx: ActionContext): Promise<ActionOutcome> {
  const action = 'save_employer_lead' as const;
  const f = ctx.fields;
  const { professions, quantity } = rolesText(f);
  const values = {
    company_name: clean(f.company_name),
    contact_name: clean(f.full_name),
    country: clean(f.employer_country),
    city: clean(f.employer_city),
    professions,
    quantity,
    salary_range: clean(f.salary_offered),
    comments: f.start_date ? `Start: ${f.start_date}` : null,
  };
  const db = supabaseAdminClient();
  const existing = await findLatestByPhone('employer_leads', 'phone_number', 'id, company_name, contact_name, country, city, professions, quantity, salary_range, comments', ctx.phone);
  if (existing) {
    const changes = fillEmpty(existing, values);
    if (!Object.keys(changes).length) return { action, status: 'unchanged' };
    const { error } = await db.from('employer_leads').update(changes).eq('id', existing.id);
    if (error) throw error;
    return { action, status: 'updated', detail: Object.keys(changes).join(',') };
  }
  const { error } = await db.from('employer_leads').insert({
    ...values,
    phone_number: ctx.phone,
    conversation_id: ctx.conversationId,
    payload: { source: 'whatsapp_assistant', fields: f },
    status: 'new',
  });
  if (error) throw error;
  await markNewLead(ctx, 'employer', [values.company_name, professions, values.country].filter(Boolean).join(' · ') || 'Hiring request from WhatsApp (assistant)');
  return { action, status: 'created' };
}

async function saveAgencyLead(ctx: ActionContext): Promise<ActionOutcome> {
  const action = 'save_agency_lead' as const;
  const f = ctx.fields;
  const place = [clean(f.current_city) || clean(f.employer_city), clean(f.employer_country)].filter(Boolean).join(', ') || null;
  const values = {
    company_name: clean(f.agency_name),
    applicant_name: clean(f.full_name) || clean(f.agency_name),
    city_country: place,
  };
  const db = supabaseAdminClient();
  const existing = await findLatestByPhone('partner_applications', 'phone_number', 'id, company_name, applicant_name, city_country', ctx.phone);
  if (existing) {
    const changes = fillEmpty(existing, values);
    if (!Object.keys(changes).length) return { action, status: 'unchanged' };
    const { error } = await db.from('partner_applications').update(changes).eq('id', existing.id);
    if (error) throw error;
    return { action, status: 'updated', detail: Object.keys(changes).join(',') };
  }
  const { error } = await db.from('partner_applications').insert({
    ...values,
    phone_number: ctx.phone,
    conversation_id: ctx.conversationId,
    partner_type: 'Recruitment agency',
    payload: { source: 'whatsapp_assistant', licence: f.agency_licence, wants: f.agency_wants, fields: f },
    status: 'pending',
  });
  if (error) throw error;
  await markNewLead(ctx, 'agency', ['Agency', values.company_name, place].filter(Boolean).join(' · '));
  return { action, status: 'created' };
}

async function sendPortalLink(ctx: ActionContext): Promise<ActionOutcome> {
  const action = 'send_portal_link' as const;
  const last = portalLinkSentAt.get(ctx.phone);
  if (last && Date.now() - last < PORTAL_LINK_REPEAT_MS) return { action, status: 'skipped', detail: 'sent in the last 10 minutes' };
  const user = await findLatestByPhone('users', 'phone', 'email, name, role', ctx.phone);
  const role = String(user?.role || '');
  if (!user?.email || (role !== 'partner' && role !== 'employer')) return { action, status: 'skipped', detail: 'no partner or employer portal account for this phone' };
  portalLinkSentAt.set(ctx.phone, Date.now());
  const delivery = await dispatchPortalAccessLink({ name: user.name || null, email: user.email, phone: ctx.phone, role: role as 'partner' | 'employer' });
  return delivery.whatsapp.sent ? { action, status: 'sent' } : { action, status: 'failed', detail: delivery.whatsapp.error || 'not sent' };
}

/** Pure helpers, exported for the offline tests. */
export const actionHelpers = { fillEmpty, rolesText };

/** Runs the actions checkActions() allowed. Never throws; each outcome is logged. */
export async function runAssistantActions(results: ActionResult[], ctx: ActionContext): Promise<ActionOutcome[]> {
  const outcomes: ActionOutcome[] = [];
  for (const r of results) {
    if (r.status !== 'ok') {
      outcomes.push({ action: r.action, status: 'skipped', detail: r.reason });
      continue;
    }
    try {
      switch (r.action) {
        case 'save_candidate': outcomes.push(await saveCandidate(ctx)); break;
        case 'save_employer_lead': outcomes.push(await saveEmployerLead(ctx)); break;
        case 'save_agency_lead': outcomes.push(await saveAgencyLead(ctx)); break;
        case 'send_portal_link': outcomes.push(await sendPortalLink(ctx)); break;
        default: outcomes.push({ action: r.action, status: 'skipped', detail: 'not available yet' });
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String((err as any)?.message ?? err);
      logger.warn('Assistant action failed (non-fatal)', { action: r.action, err: detail });
      outcomes.push({ action: r.action, status: 'failed', detail: detail.slice(0, 200) });
    }
  }
  return outcomes;
}
