/**
 * One-off: tag existing WhatsApp chats as employer / agency / partner from our records,
 * so the inbox's Employers and Agencies filters are useful from day one.
 *
 * Needs migration 047. Dry run by default (prints counts only); pass --apply to write.
 *   node dist/scripts/backfillWhatsAppContactTypes.js           # dry run
 *   node dist/scripts/backfillWhatsAppContactTypes.js --apply   # write
 *
 * Matching is by the full phone number (canonical form), never by a partial match.
 * A type staff set by hand is never changed.
 */
import 'dotenv/config';

import { supabaseAdminClient } from '../config/database';
import { canonicalPhone } from '../services/whatsappAssistant/phone';
import { contactTypeForPartnerType, setConversationContactType } from '../services/whatsappAssistant/contactType';

const PAGE = 1000;

async function readAll<T>(table: string, columns: string): Promise<T[]> {
  const db = supabaseAdminClient();
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await db.from(table).select(columns).range(from, from + PAGE - 1);
    if (error) throw new Error(`${table}: ${error.message}`);
    rows.push(...((data ?? []) as unknown as T[]));
    if (!data || data.length < PAGE) return rows;
  }
}

async function main() {
  const apply = process.argv.includes('--apply');

  const conversations = await readAll<{ id: string; phone_number: string; contact_type: string | null; contact_type_source: string | null }>(
    'whatsapp_conversations',
    'id,phone_number,contact_type,contact_type_source',
  );
  const employers = await readAll<{ phone_number: string | null }>('employer_leads', 'phone_number');
  const partners = await readAll<{ phone_number: string | null; partner_type: string | null; created_at: string }>(
    'partner_applications',
    'phone_number,partner_type,created_at',
  );

  // Phone → type. Employer records win over partner records for the same number.
  const typeByPhone = new Map<string, 'employer' | 'agency' | 'partner'>();
  for (const p of partners.sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    const key = canonicalPhone(p.phone_number);
    if (key.length >= 10) typeByPhone.set(key, contactTypeForPartnerType(p.partner_type));
  }
  for (const e of employers) {
    const key = canonicalPhone(e.phone_number);
    if (key.length >= 10) typeByPhone.set(key, 'employer');
  }

  const planned = { employer: 0, agency: 0, partner: 0 };
  let skippedStaff = 0;
  let unchanged = 0;
  let written = 0;

  for (const conv of conversations) {
    const type = typeByPhone.get(canonicalPhone(conv.phone_number));
    if (!type) continue;
    if (conv.contact_type_source === 'staff') {
      skippedStaff++;
      continue;
    }
    if (conv.contact_type === type && conv.contact_type_source === 'record') {
      unchanged++;
      continue;
    }
    planned[type]++;
    if (apply) {
      const changed = await setConversationContactType({ conversationId: conv.id, type, source: 'record', confidence: 1 });
      if (changed) written++;
    }
  }

  console.log(apply ? 'Contact type backfill (applied)' : 'Contact type backfill (dry run — nothing written)');
  console.log(`Chats checked: ${conversations.length}`);
  console.log(`To tag: employer ${planned.employer}, agency ${planned.agency}, partner ${planned.partner}`);
  console.log(`Already tagged from records: ${unchanged}; set by staff (left alone): ${skippedStaff}`);
  if (apply) console.log(`Written: ${written}`);
}

main().catch((err) => {
  console.error('Backfill failed:', err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
