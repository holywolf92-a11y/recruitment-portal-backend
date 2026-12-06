import { supabaseAdminClient } from '../config/database';
import { AppError, ErrorType, NotFoundError, createLogger } from '../utils/errorHandling';
import { saveInboundMediaCopy, type InboundMediaMessage } from './whatsappInboundMediaService';
import { phoneOrFilter, samePhone } from './whatsappAssistant/phone';

const logger = createLogger('WhatsAppInboxService');

export type ReplyMode = 'ai' | 'human';
export type MessageDirection = 'inbound' | 'outbound' | 'ai';

export interface WhatsAppConversation {
  id: string;
  phone_number: string;
  display_name: string | null;
  candidate_id: string | null;
  last_message_preview: string | null;
  last_message_at: string | null;
  last_inbound_at: string | null;
  unread_count: number;
  reply_mode: ReplyMode;
  taken_over_by: string | null;
  taken_over_at: string | null;
  created_at: string;
  updated_at: string;
  /** Migration 047. */
  contact_type?: string | null;
  contact_type_source?: string | null;
  contact_type_check?: boolean | null;
}

export interface WhatsAppConversationView extends WhatsAppConversation {
  candidate_name?: string | null;
  taken_over_by_name?: string | null;
}

export interface WhatsAppMessage {
  id: string;
  conversation_id: string;
  direction: MessageDirection;
  message_type: string;
  from_number: string | null;
  to_number: string | null;
  body: string | null;
  meta_message_id: string | null;
  status: string;
  is_template: boolean;
  template_name: string | null;
  media_id: string | null;
  mime_type: string | null;
  file_name: string | null;
  raw: any;
  sent_by_user_id: string | null;
  created_at: string;
}

function isDuplicateKeyError(error: any): boolean {
  const msg = String(error?.message || '');
  return msg.toLowerCase().includes('duplicate key') || String(error?.code || '') === '23505';
}

function normalizePhoneDigits(value: string): string {
  return String(value || '').replace(/\D/g, '');
}

/** The candidate with exactly this number (after normalising), never one whose number merely contains it. */
async function findCandidateByPhone(phoneNumber: string): Promise<{ id: string; name: string; phone: string | null } | null> {
  const digits = normalizePhoneDigits(phoneNumber);
  if (!digits || digits.length < 7) return null;
  const filter = phoneOrFilter('phone', phoneNumber);
  if (!filter) return null;

  const db = supabaseAdminClient();
  const { data, error } = await db
    .from('candidates')
    .select('id,name,phone')
    .or(filter)
    .order('created_at', { ascending: false })
    .limit(10);

  if (error) return null;
  const row = ((data ?? []) as any[]).find((r) => samePhone(r?.phone, phoneNumber));
  if (!row?.id) return null;
  return { id: String(row.id), name: String(row.name), phone: row.phone ?? null };
}

async function hydrateConversations(conversations: WhatsAppConversation[]): Promise<WhatsAppConversationView[]> {
  if (!conversations.length) return [];

  const candidateIds = Array.from(new Set(conversations.map((c) => c.candidate_id).filter(Boolean) as string[]));
  const userIds = Array.from(new Set(conversations.map((c) => c.taken_over_by).filter(Boolean) as string[]));

  const db = supabaseAdminClient();

  const [candidatesRes, usersRes] = await Promise.all([
    candidateIds.length ? db.from('candidates').select('id,name').in('id', candidateIds) : Promise.resolve({ data: [], error: null } as any),
    userIds.length ? db.from('users').select('id,name,email').in('id', userIds) : Promise.resolve({ data: [], error: null } as any),
  ]);

  const candidateNameById = new Map<string, string>();
  if (!candidatesRes.error) {
    for (const row of candidatesRes.data ?? []) {
      if (row?.id && row?.name) candidateNameById.set(String(row.id), String(row.name));
    }
  }

  const userNameById = new Map<string, string>();
  if (!usersRes.error) {
    for (const row of usersRes.data ?? []) {
      const id = row?.id ? String(row.id) : null;
      if (!id) continue;
      const name = (row?.name && String(row.name).trim()) || (row?.email && String(row.email).trim()) || '';
      if (name) userNameById.set(id, name);
    }
  }

  return conversations.map((c) => ({
    ...c,
    candidate_name: c.candidate_id ? candidateNameById.get(c.candidate_id) ?? null : null,
    taken_over_by_name: c.taken_over_by ? userNameById.get(c.taken_over_by) ?? null : null,
  }));
}

// The inbox list never needs the bot's working state (bot_flow / bot_step / bot_data),
// which made every list request several times heavier.
const BASE_LIST_COLUMNS =
  'id,phone_number,display_name,candidate_id,last_message_preview,last_message_at,last_inbound_at,unread_count,reply_mode,taken_over_by,taken_over_at,created_at,updated_at';
// Contact type columns come with migration 047; until it has run the list works without them.
const TYPE_LIST_COLUMNS = ',contact_type,contact_type_check,contact_type_source';
let typeColumnsAvailable: boolean | null = null;

function isMissingTypeColumn(error: any): boolean {
  return /contact_type/i.test(String(error?.message ?? '')) || String(error?.code ?? '') === '42703';
}

export function areContactTypesAvailable(): boolean {
  return typeColumnsAvailable !== false;
}

// Characters that would break a PostgREST `or=(...)` filter or act as wildcards.
function cleanSearchTerm(value: string): string {
  return String(value || '').replace(/[,()%*\\:"']/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
}

export type ConversationFilter = 'all' | 'unread' | 'favorites' | 'mine' | 'employers' | 'agencies';

/** The inbox's Employers and Agencies filters (owner, 6 Dec 2026: filters instead of named alert recipients). */
const TYPE_FILTERS: Partial<Record<ConversationFilter, string[]>> = {
  employers: ['employer'],
  agencies: ['agency', 'partner'],
};

export function parseConversationFilter(value: unknown): ConversationFilter {
  return value === 'unread' || value === 'favorites' || value === 'mine' || value === 'employers' || value === 'agencies'
    ? value
    : 'all';
}

const FAVORITES_TABLE = 'whatsapp_conversation_favorites';
const MAX_FAVORITES = 500;

/** The table is created by migration 046; until it exists, favorites are simply off. */
function isMissingTable(error: any): boolean {
  const code = String(error?.code ?? '');
  return code === '42P01' || code === 'PGRST205' || /does not exist|could not find the table/i.test(String(error?.message ?? ''));
}

/** Chat ids this staff member starred; `available` is false until migration 046 has run. */
export async function listFavoriteConversationIds(userId: string): Promise<{ ids: string[]; available: boolean }> {
  const { data, error } = await supabaseAdminClient()
    .from(FAVORITES_TABLE)
    .select('conversation_id')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(MAX_FAVORITES);
  if (error) {
    if (isMissingTable(error)) return { ids: [], available: false };
    logger.error('Failed to list favorite conversations', error);
    throw new AppError('Failed to list favorite conversations', ErrorType.DATABASE, 500);
  }
  return { ids: (data ?? []).map((row: any) => String(row.conversation_id)), available: true };
}

export async function setConversationFavorite(userId: string, conversationId: string, favorite: boolean) {
  const db = supabaseAdminClient();
  const { error } = favorite
    ? await db.from(FAVORITES_TABLE).upsert({ user_id: userId, conversation_id: conversationId }, { onConflict: 'user_id,conversation_id' })
    : await db.from(FAVORITES_TABLE).delete().eq('user_id', userId).eq('conversation_id', conversationId);
  if (error) {
    if (isMissingTable(error)) throw new AppError('Favorites are not set up yet', ErrorType.VALIDATION, 503);
    logger.error('Failed to update favorite conversation', error);
    throw new AppError('Failed to update favorite', ErrorType.DATABASE, 500);
  }
  return { favorite };
}

/** Adds `is_favorite` for the staff member looking at the list. */
export async function markFavorites<T extends { id: string }>(conversations: T[], userId: string | undefined) {
  if (!userId || !conversations.length) return conversations.map((c) => ({ ...c, is_favorite: false }));
  const { ids } = await listFavoriteConversationIds(userId);
  const favorites = new Set(ids);
  return conversations.map((c) => ({ ...c, is_favorite: favorites.has(String(c.id)) }));
}

async function countByTypes(types: string[]): Promise<number | null> {
  if (typeColumnsAvailable === false) return null;
  const { count, error } = await supabaseAdminClient()
    .from('whatsapp_conversations')
    .select('id', { count: 'exact', head: true })
    .in('contact_type', types);
  if (error) {
    if (isMissingTypeColumn(error)) {
      typeColumnsAvailable = false;
      return null;
    }
    logger.warn('Failed to count conversations by type', { err: error.message });
    return null;
  }
  typeColumnsAvailable = true;
  return count ?? 0;
}

/** Numbers for the filter chips: waiting for a reply, starred, taken over by me, employers, agencies. */
export async function countConversationFilters(userId: string | undefined) {
  const db = supabaseAdminClient();
  const [unreadRes, mineRes, favorites, employers, agencies] = await Promise.all([
    db.from('whatsapp_conversations').select('id', { count: 'exact', head: true }).gt('unread_count', 0),
    userId
      ? db.from('whatsapp_conversations').select('id', { count: 'exact', head: true }).eq('taken_over_by', userId)
      : Promise.resolve({ count: 0, error: null } as any),
    userId ? listFavoriteConversationIds(userId) : Promise.resolve({ ids: [], available: false }),
    countByTypes(TYPE_FILTERS.employers!),
    countByTypes(TYPE_FILTERS.agencies!),
  ]);
  if (unreadRes.error || mineRes.error) {
    logger.error('Failed to count conversation filters', unreadRes.error || mineRes.error);
    throw new AppError('Failed to count conversations', ErrorType.DATABASE, 500);
  }
  return {
    unread: unreadRes.count ?? 0,
    mine: mineRes.count ?? 0,
    favorites: favorites.ids.length,
    favoritesAvailable: favorites.available,
    employers: employers ?? 0,
    agencies: agencies ?? 0,
    typesAvailable: employers !== null && agencies !== null,
  };
}

export async function listConversations(params?: {
  limit?: number;
  offset?: number;
  search?: string;
  filter?: ConversationFilter;
  userId?: string;
}) {
  const limit = Math.min(Math.max(params?.limit ?? 50, 1), 100);
  const offset = Math.max(params?.offset ?? 0, 0);
  const search = cleanSearchTerm(params?.search ?? '');
  const filter = params?.filter ?? 'all';
  const userId = params?.userId;

  const db = supabaseAdminClient();
  const typeFilter = TYPE_FILTERS[filter];
  if (typeFilter && typeColumnsAvailable === false) return { conversations: [], total: 0, limit, offset };
  const favoriteIds =
    filter === 'favorites' ? (userId ? (await listFavoriteConversationIds(userId)).ids : ([] as string[])) : null;
  if (filter === 'mine' && !userId) return { conversations: [], total: 0, limit, offset };
  if (favoriteIds && !favoriteIds.length) return { conversations: [], total: 0, limit, offset };

  const buildQuery = (withTypes: boolean) => {
    let query = db
      .from('whatsapp_conversations')
      .select(withTypes ? BASE_LIST_COLUMNS + TYPE_LIST_COLUMNS : BASE_LIST_COLUMNS, { count: 'exact' })
      .order('last_message_at', { ascending: false, nullsFirst: false });
    if (filter === 'unread') query = query.gt('unread_count', 0);
    if (filter === 'mine' && userId) query = query.eq('taken_over_by', userId);
    if (favoriteIds) query = query.in('id', favoriteIds);
    if (typeFilter) query = query.in('contact_type', typeFilter);
    return query;
  };

  let query = buildQuery(typeColumnsAvailable !== false);
  let lastSearchFilters: string[] = [];

  if (search) {
    // Search every conversation, not just the page on screen: number, WhatsApp name,
    // or the linked candidate's name.
    const filters = [`display_name.ilike.%${search}%`];
    const digits = search.replace(/\D/g, '');
    if (digits.length >= 3) {
      // People type "0300…" for Pakistani numbers that are stored as "92300…".
      const key = digits.startsWith('0') ? digits.slice(1) : digits;
      filters.push(`phone_number.ilike.%${key}%`);
    }
    if (/[a-z]/i.test(search)) {
      const { data: matches } = await db.from('candidates').select('id').ilike('name', `%${search}%`).limit(200);
      const ids = (matches ?? []).map((row: any) => String(row.id)).filter(Boolean);
      if (ids.length) filters.push(`candidate_id.in.(${ids.join(',')})`);
    }
    lastSearchFilters = filters;
    query = query.or(filters.join(','));
  }

  let { data, error, count } = await query.range(offset, offset + limit - 1);

  if (error && isMissingTypeColumn(error)) {
    // Migration 047 has not run yet: list without contact types.
    typeColumnsAvailable = false;
    if (typeFilter) return { conversations: [], total: 0, limit, offset };
    let retry = buildQuery(false);
    if (search) retry = retry.or(lastSearchFilters.join(','));
    ({ data, error, count } = await retry.range(offset, offset + limit - 1));
  } else if (!error) {
    if (typeColumnsAvailable !== false) typeColumnsAvailable = true;
  }

  if (error) {
    logger.error('Failed to list conversations', error);
    throw new AppError('Failed to list conversations', ErrorType.DATABASE, 500);
  }

  const hydrated = await hydrateConversations((data ?? []) as unknown as WhatsAppConversation[]);
  const conversations = await markFavorites(hydrated, userId);
  return { conversations, total: count ?? 0, limit, offset };
}

const STAFF_SETTABLE_TYPES = ['job_seeker', 'candidate', 'employer', 'agency', 'partner', 'staff', 'other'];

/**
 * Staff set (or clear) who a chat is with. A staff choice is final for the AI, and it is saved
 * as feedback so wrong automatic guesses can be reviewed.
 */
export async function setConversationContactTypeByStaff(conversationId: string, type: string | null, staffUserId: string) {
  if (type !== null && !STAFF_SETTABLE_TYPES.includes(type)) {
    throw new AppError('Unknown contact type', ErrorType.VALIDATION, 400);
  }
  const db = supabaseAdminClient();
  const { data: before, error: readError } = await db
    .from('whatsapp_conversations')
    .select('id,contact_type,contact_type_source')
    .eq('id', conversationId)
    .maybeSingle();
  if (readError) {
    if (isMissingTypeColumn(readError)) throw new AppError('Contact types are not set up yet (migration 047)', ErrorType.VALIDATION, 503);
    throw new AppError('Failed to load conversation', ErrorType.DATABASE, 500);
  }
  if (!before) throw new NotFoundError('Conversation');

  const { data, error } = await db
    .from('whatsapp_conversations')
    .update({
      contact_type: type,
      contact_type_source: type ? 'staff' : 'none',
      contact_type_confidence: type ? 1 : null,
      contact_type_check: false,
    })
    .eq('id', conversationId)
    .select('*')
    .single();
  if (error || !data) throw new AppError('Failed to update contact type', ErrorType.DATABASE, 500);

  const previous = (before as any).contact_type ?? null;
  if (previous !== type) {
    const { error: feedbackError } = await db.from('wa_ai_feedback').insert({
      conversation_id: conversationId,
      kind: 'contact_type',
      ai_value: previous ? `${previous} (${(before as any).contact_type_source || 'none'})` : null,
      staff_value: type,
      staff_user_id: staffUserId,
    });
    if (feedbackError) logger.warn('Failed to save contact type feedback (non-fatal)', { err: feedbackError.message });
  }

  const [hydrated] = await hydrateConversations([data as WhatsAppConversation]);
  return hydrated;
}

/** How many chats are waiting for a reply (unread > 0), across all chats, not just one page. */
export async function countWaitingConversations(): Promise<number> {
  const { count, error } = await supabaseAdminClient()
    .from('whatsapp_conversations')
    .select('id', { count: 'exact', head: true })
    .gt('unread_count', 0);
  if (error) {
    logger.error('Failed to count waiting conversations', error);
    throw new AppError('Failed to count waiting conversations', ErrorType.DATABASE, 500);
  }
  return count ?? 0;
}

export async function getConversation(conversationId: string) {
  const db = supabaseAdminClient();
  const { data, error } = await db
    .from('whatsapp_conversations')
    .select('*')
    .eq('id', conversationId)
    .single();

  if (error || !data) {
    throw new NotFoundError('Conversation');
  }

  const [hydrated] = await hydrateConversations([data as WhatsAppConversation]);
  return (hydrated ?? (data as WhatsAppConversation)) as WhatsAppConversationView;
}

// Everything the chat view shows, without the full webhook payload in `raw` (which made
// long chats ~3x heavier). `buttons`/`kind` come from bot messages; `inbound` is the
// original WhatsApp message, for button replies, reactions and similar.
const MESSAGE_VIEW_COLUMNS =
  'id,conversation_id,direction,message_type,body,status,created_at,media_id,mime_type,file_name,' +
  'meta_message_id,is_template,template_name,sent_by_user_id,' +
  'buttons:raw->buttons,kind:raw->>kind,inbound:raw->entry->0->changes->0->value->messages->0';

export async function listMessages(conversationId: string, params?: { limit?: number; before?: string }) {
  const limit = Math.min(Math.max(params?.limit ?? 200, 1), 500);
  const before = params?.before && !Number.isNaN(Date.parse(params.before)) ? new Date(params.before).toISOString() : null;

  const db = supabaseAdminClient();
  // Newest first, so a long chat always shows its latest messages; older ones are paged
  // in with `before`. (This used to return the OLDEST 200, hiding everything newer.)
  let query = db
    .from('whatsapp_messages')
    .select(MESSAGE_VIEW_COLUMNS)
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: false })
    .limit(limit + 1);
  if (before) query = query.lt('created_at', before);

  const { data, error } = await query;

  if (error) {
    logger.error('Failed to list messages', error);
    throw new AppError('Failed to list messages', ErrorType.DATABASE, 500);
  }

  const rows = (data ?? []) as unknown as WhatsAppMessage[];
  const hasMore = rows.length > limit;
  const messages = rows.slice(0, limit).reverse();
  return { messages, hasMore };
}

export async function markConversationRead(conversationId: string) {
  const db = supabaseAdminClient();
  const { data, error } = await db
    .from('whatsapp_conversations')
    .update({ unread_count: 0 })
    .eq('id', conversationId)
    .select('*')
    .single();

  if (error || !data) {
    throw new AppError('Failed to mark read', ErrorType.DATABASE, 500);
  }

  return data as WhatsAppConversation;
}

export async function takeOverConversation(conversationId: string, userId: string) {
  const conversation = await getConversation(conversationId);

  if (conversation.reply_mode === 'human' && conversation.taken_over_by && conversation.taken_over_by !== userId) {
    throw new AppError('Conversation already taken over by another admin', ErrorType.FORBIDDEN, 409);
  }

  const db = supabaseAdminClient();
  const { data, error } = await db
    .from('whatsapp_conversations')
    .update({ reply_mode: 'human', taken_over_by: userId, taken_over_at: new Date().toISOString() })
    .eq('id', conversationId)
    .select('*')
    .single();

  if (error || !data) {
    throw new AppError('Failed to take over conversation', ErrorType.DATABASE, 500);
  }

  return data as WhatsAppConversation;
}

export async function returnConversationToAI(conversationId: string) {
  const db = supabaseAdminClient();
  const { data, error } = await db
    .from('whatsapp_conversations')
    .update({ reply_mode: 'ai', taken_over_by: null, taken_over_at: null })
    .eq('id', conversationId)
    .select('*')
    .single();

  if (error || !data) {
    throw new AppError('Failed to return conversation to AI', ErrorType.DATABASE, 500);
  }

  return data as WhatsAppConversation;
}

export async function ensureConversationForPhone(phoneNumber: string) {
  const db = supabaseAdminClient();

  const { data: existing, error: existingError } = await db
    .from('whatsapp_conversations')
    .select('*')
    .eq('phone_number', phoneNumber)
    .maybeSingle();

  if (existingError) {
    throw new AppError('Failed to load conversation', ErrorType.DATABASE, 500);
  }

  if (existing) {
    const existingConversation = existing as WhatsAppConversation;
    if (!existingConversation.candidate_id) {
      const candidate = await findCandidateByPhone(phoneNumber);
      if (candidate) {
        const { data: updated } = await db
          .from('whatsapp_conversations')
          .update({ candidate_id: candidate.id, display_name: existingConversation.display_name ?? candidate.name })
          .eq('id', existingConversation.id)
          .select('*')
          .single();
        if (updated) return updated as WhatsAppConversation;
      }
    }
    return existingConversation;
  }

  const { data: created, error: createError } = await db
    .from('whatsapp_conversations')
    .insert({ phone_number: phoneNumber, unread_count: 0, reply_mode: 'ai' })
    .select('*')
    .single();

  if (createError || !created) {
    throw new AppError('Failed to create conversation', ErrorType.DATABASE, 500);
  }

  const createdConversation = created as WhatsAppConversation;
  const candidate = await findCandidateByPhone(phoneNumber);
  if (candidate) {
    const { data: updated } = await db
      .from('whatsapp_conversations')
      .update({ candidate_id: candidate.id, display_name: createdConversation.display_name ?? candidate.name })
      .eq('id', createdConversation.id)
      .select('*')
      .single();
    if (updated) return updated as WhatsAppConversation;
  }

  return createdConversation;
}

export async function recordInboundMessage(params: {
  phoneNumber: string;
  toPhoneNumberId?: string;
  metaMessageId?: string;
  bodyPreview?: string;
  messageType?: string;
  raw?: any;
  media?: { mediaId?: string; mimeType?: string; fileName?: string };
  receivedAt?: Date;
}) {
  const receivedAtIso = (params.receivedAt ?? new Date()).toISOString();

  const conversation = await ensureConversationForPhone(params.phoneNumber);

  const db = supabaseAdminClient();

  // Insert message first (idempotency on meta_message_id)
  const { data: inserted, error: insertError } = await db
    .from('whatsapp_messages')
    .insert({
      conversation_id: conversation.id,
      direction: 'inbound',
      message_type: params.messageType ?? 'text',
      from_number: params.phoneNumber,
      to_number: params.toPhoneNumberId ?? null,
      body: params.bodyPreview ?? null,
      meta_message_id: params.metaMessageId ?? null,
      status: 'received',
      raw: params.raw ?? null,
      media_id: params.media?.mediaId ?? null,
      mime_type: params.media?.mimeType ?? null,
      file_name: params.media?.fileName ?? null,
      created_at: receivedAtIso,
    })
    .select('*')
    .single();

  if (insertError) {
    if (isDuplicateKeyError(insertError)) {
      return { conversation, message: null, duplicated: true as const };
    }
    logger.error('Failed to insert inbound message', insertError);
    throw new AppError('Failed to record inbound message', ErrorType.DATABASE, 500);
  }

  // Update conversation with incremented unread_count
  const nextUnread = (conversation.unread_count ?? 0) + 1;
  const { data: updatedConversation, error: updateError } = await db
    .from('whatsapp_conversations')
    .update({
      last_message_preview: params.bodyPreview ?? null,
      last_message_at: receivedAtIso,
      last_inbound_at: receivedAtIso,
      unread_count: nextUnread,
    })
    .eq('id', conversation.id)
    .select('*')
    .single();

  if (updateError || !updatedConversation) {
    logger.error('Failed to update conversation for inbound', updateError);
    // Fail open: message is stored; conversation update can be retried later
    return { conversation, message: inserted as WhatsAppMessage, duplicated: false as const };
  }

  return {
    conversation: updatedConversation as WhatsAppConversation,
    message: inserted as WhatsAppMessage,
    duplicated: false as const,
  };
}

export async function recordOutboundMessage(params: {
  conversationId: string;
  direction: 'outbound' | 'ai';
  fromNumberId?: string;
  toPhoneNumber: string;
  body: string;
  metaMessageId?: string;
  status?: string;
  raw?: any;
  sentByUserId?: string;
  sentAt?: Date;
  /** False for messages that aren't a reply (e.g. scheduled reminders): unread is left as is. */
  countsAsReply?: boolean;
  /** Media sent by staff: image / video / audio / document plus the WhatsApp media id. */
  messageType?: string;
  mediaId?: string;
  mimeType?: string;
  fileName?: string;
}) {
  const sentAtIso = (params.sentAt ?? new Date()).toISOString();
  const db = supabaseAdminClient();

  const { data: inserted, error: insertError } = await db
    .from('whatsapp_messages')
    .insert({
      conversation_id: params.conversationId,
      direction: params.direction,
      message_type: params.messageType ?? 'text',
      media_id: params.mediaId ?? null,
      mime_type: params.mimeType ?? null,
      file_name: params.fileName ?? null,
      from_number: params.fromNumberId ?? null,
      to_number: params.toPhoneNumber,
      body: params.body,
      meta_message_id: params.metaMessageId ?? null,
      status: params.status ?? 'sent',
      raw: params.raw ?? null,
      sent_by_user_id: params.sentByUserId ?? null,
      created_at: sentAtIso,
    })
    .select('*')
    .single();

  if (insertError) {
    if (isDuplicateKeyError(insertError)) {
      return { message: null, duplicated: true as const };
    }
    logger.error('Failed to insert outbound message', insertError);
    throw new AppError('Failed to record outbound message', ErrorType.DATABASE, 500);
  }

  // Update conversation last message. A reply (staff, AI or bot) means the chat has been
  // answered, so it no longer counts as unread — otherwise every AI-handled chat piles up
  // unread messages nobody needs to look at.
  await db
    .from('whatsapp_conversations')
    .update({
      last_message_preview: params.body,
      last_message_at: sentAtIso,
      ...(params.countsAsReply === false ? {} : { unread_count: 0 }),
    })
    .eq('id', params.conversationId);

  return { message: inserted as WhatsAppMessage, duplicated: false as const };
}

export async function recordTemplateMessage(params: {
  conversationId: string;
  fromNumberId?: string;
  toPhoneNumber: string;
  templateName: string;
  language: string;
  /** The text the candidate sees (variables filled in). Without it the inbox shows "[template:name]". */
  text?: string;
  /** Chat-list preview; defaults to the stored text. */
  preview?: string;
  metaMessageId?: string;
  status?: string;
  raw?: any;
  sentByUserId?: string;
  sentAt?: Date;
}) {
  const sentAtIso = (params.sentAt ?? new Date()).toISOString();
  const db = supabaseAdminClient();

  const body = params.text?.trim() ? params.text.trim() : `[template:${params.templateName}]`;

  const { data: inserted, error: insertError } = await db
    .from('whatsapp_messages')
    .insert({
      conversation_id: params.conversationId,
      direction: 'outbound',
      message_type: 'template',
      from_number: params.fromNumberId ?? null,
      to_number: params.toPhoneNumber,
      body,
      meta_message_id: params.metaMessageId ?? null,
      status: params.status ?? 'sent',
      is_template: true,
      template_name: params.templateName,
      raw: params.raw ?? { language: params.language },
      sent_by_user_id: params.sentByUserId ?? null,
      created_at: sentAtIso,
    })
    .select('*')
    .single();

  if (insertError) {
    if (isDuplicateKeyError(insertError)) {
      return { message: null, duplicated: true as const };
    }
    logger.error('Failed to insert template message', insertError);
    throw new AppError('Failed to record template message', ErrorType.DATABASE, 500);
  }

  await db
    .from('whatsapp_conversations')
    .update({ last_message_preview: params.preview?.trim() || body, last_message_at: sentAtIso, unread_count: 0 })
    .eq('id', params.conversationId);

  return { message: inserted as WhatsAppMessage, duplicated: false as const };
}

export async function updateMessageStatus(metaMessageId: string, status: string) {
  const db = supabaseAdminClient();
  const { data, error } = await db
    .from('whatsapp_messages')
    .update({ status })
    .eq('meta_message_id', metaMessageId)
    .select('*')
    .maybeSingle();

  if (error) {
    logger.error('Failed to update message status', error);
    throw new AppError('Failed to update status', ErrorType.DATABASE, 500);
  }

  return data as WhatsAppMessage | null;
}

/**
 * Whether a free-form message may be sent: the customer wrote within the last 24h.
 * The window is per business number, so pass the sending number's phone number id to
 * count only messages sent to that number.
 */
export type MessagingWindow = {
  /** Free-form messages allowed (the person wrote within the last 24 hours). */
  open: boolean;
  lastInboundAt: string | null;
  /** When the window closes (or closed); null if the person never wrote to this number. */
  expiresAt: string | null;
};

export async function getMessagingWindow(conversationId: string, businessPhoneNumberId?: string): Promise<MessagingWindow> {
  const db = supabaseAdminClient();
  let query = db
    .from('whatsapp_messages')
    .select('created_at')
    .eq('conversation_id', conversationId)
    .eq('direction', 'inbound');
  if (businessPhoneNumberId) query = query.eq('to_number', businessPhoneNumberId);
  const { data, error } = await query
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    logger.error('Failed to check 24h window', error);
    throw new AppError('Failed to check messaging window', ErrorType.DATABASE, 500);
  }

  if (!data?.created_at) return { open: false, lastInboundAt: null, expiresAt: null };

  const expiresMs = new Date(data.created_at).getTime() + 24 * 60 * 60 * 1000;
  return { open: Date.now() <= expiresMs, lastInboundAt: data.created_at, expiresAt: new Date(expiresMs).toISOString() };
}

export async function isWithin24HourWindow(conversationId: string, businessPhoneNumberId?: string) {
  return (await getMessagingWindow(conversationId, businessPhoneNumberId)).open;
}

export async function ensureHumanModeForSending(conversationId: string, userId: string) {
  const conversation = await getConversation(conversationId);

  if (conversation.reply_mode === 'human') {
    if (conversation.taken_over_by && conversation.taken_over_by !== userId) {
      throw new AppError('Conversation already taken over by another admin', ErrorType.FORBIDDEN, 409);
    }
    if (!conversation.taken_over_by) {
      return takeOverConversation(conversationId, userId);
    }
    return conversation;
  }

  // If admin sends while AI mode is active: switch to human mode automatically
  return takeOverConversation(conversationId, userId);
}

export async function getMessageMediaUrl(
  messageId: string
): Promise<{ url: string | null; fileName: string | null; expired?: boolean }> {
  const db = supabaseAdminClient();
  const { data } = await db
    .from('whatsapp_messages')
    .select('id,media_id,mime_type,file_name,message_type,raw')
    .eq('id', messageId)
    .maybeSingle();
  const msg = data as InboundMediaMessage | null;
  if (!msg) return { url: null, fileName: null };

  const signedUrl = async (bucket: string | null | undefined, storagePath: string) => {
    const { data: signed } = await db.storage.from(bucket || 'documents').createSignedUrl(storagePath, 3600);
    return signed?.signedUrl ?? null;
  };

  // A copy already kept: media sent from the inbox (whatsappMediaService) or a customer's
  // photo / voice note saved for the inbox (whatsappInboundMediaService).
  const raw = (msg.raw ?? {}) as { storage_bucket?: string; storage_path?: string; media_expired?: boolean };
  if (raw.storage_path) {
    return { url: await signedUrl(raw.storage_bucket, raw.storage_path), fileName: msg.file_name ?? null };
  }

  if (!msg.media_id) return { url: null, fileName: msg.file_name ?? null };

  // CVs (PDFs) are kept by the CV pipeline as inbox attachments.
  const { data: att } = await db
    .from('inbox_attachments')
    .select('storage_bucket,storage_path,file_name')
    .eq('whatsapp_media_id', msg.media_id)
    .limit(1)
    .maybeSingle();
  if (att?.storage_path) {
    return { url: await signedUrl(att.storage_bucket, att.storage_path), fileName: att.file_name ?? msg.file_name ?? null };
  }

  // Nothing kept yet (e.g. received before copies were saved): fetch it from WhatsApp now.
  if (raw.media_expired) return { url: null, fileName: msg.file_name ?? null, expired: true };
  const copy = await saveInboundMediaCopy(msg);
  if (copy.saved) return { url: await signedUrl(copy.bucket, copy.path), fileName: msg.file_name ?? null };
  return { url: null, fileName: msg.file_name ?? null, expired: copy.expired };
}
