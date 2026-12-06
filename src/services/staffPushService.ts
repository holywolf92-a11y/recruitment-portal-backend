import webpush, { PushSubscription } from 'web-push';
import { supabaseAdminClient } from '../config/database';
import { createLogger } from '../utils/errorHandling';

/**
 * Phone / desktop notifications for staff (Falisha Manpower Enterprises installed app).
 *
 * When a new WhatsApp message arrives, every signed-in staff device that turned
 * "Alerts" on gets a notification; tapping it opens that chat in the WhatsApp Inbox.
 *
 * Subscriptions live in the staff member's Supabase auth `app_metadata.push_subscriptions`
 * (only the service role can write app_metadata), so no extra table is needed.
 *
 * Env: WEB_PUSH_VAPID_PUBLIC_KEY, WEB_PUSH_VAPID_PRIVATE_KEY, optional WEB_PUSH_SUBJECT.
 */

const logger = createLogger('StaffPush');

const STAFF_ROLES = ['admin', 'super_admin', 'worker', 'employee', 'manager', 'recruiter', 'staff', 'viewer'];
const INACTIVE_STATUSES = ['inactive', 'suspended', 'disabled'];
const MAX_SUBSCRIPTIONS_PER_USER = 6;
const STAFF_CACHE_MS = 60_000;
const PER_CONVERSATION_COOLDOWN_MS = 30_000;

export interface StoredPushSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  createdAt: string;
  userAgent?: string;
}

let vapidReady: boolean | null = null;

export function getVapidPublicKey(): string | null {
  return (process.env.WEB_PUSH_VAPID_PUBLIC_KEY || '').trim() || null;
}

export function isStaffPushConfigured(): boolean {
  if (vapidReady !== null) return vapidReady;
  const publicKey = getVapidPublicKey();
  const privateKey = (process.env.WEB_PUSH_VAPID_PRIVATE_KEY || '').trim();
  if (!publicKey || !privateKey) {
    vapidReady = false;
    return false;
  }
  try {
    webpush.setVapidDetails((process.env.WEB_PUSH_SUBJECT || '').trim() || 'https://falishajobs.com', publicKey, privateKey);
    vapidReady = true;
  } catch (err) {
    logger.error('Invalid web push VAPID keys', { err: err instanceof Error ? err.message : String(err) });
    vapidReady = false;
  }
  return vapidReady;
}

export function isStaffRole(role: string | null | undefined): boolean {
  return STAFF_ROLES.includes(String(role || '').trim().toLowerCase());
}

function sanitizeSubscription(input: any): StoredPushSubscription | null {
  const endpoint = typeof input?.endpoint === 'string' ? input.endpoint.trim() : '';
  const p256dh = typeof input?.keys?.p256dh === 'string' ? input.keys.p256dh.trim() : '';
  const auth = typeof input?.keys?.auth === 'string' ? input.keys.auth.trim() : '';
  if (!endpoint.startsWith('https://') || endpoint.length > 1000 || !p256dh || !auth || p256dh.length > 200 || auth.length > 100) {
    return null;
  }
  return { endpoint, keys: { p256dh, auth }, createdAt: new Date().toISOString() };
}

async function readSubscriptions(userId: string): Promise<{ subs: StoredPushSubscription[]; appMetadata: Record<string, any> } | null> {
  const db = supabaseAdminClient();
  const { data, error } = await db.auth.admin.getUserById(userId);
  if (error || !data?.user) return null;
  const appMetadata = (data.user.app_metadata || {}) as Record<string, any>;
  const subs = Array.isArray(appMetadata.push_subscriptions) ? (appMetadata.push_subscriptions as StoredPushSubscription[]) : [];
  return { subs, appMetadata };
}

async function writeSubscriptions(userId: string, appMetadata: Record<string, any>, subs: StoredPushSubscription[]) {
  const db = supabaseAdminClient();
  const { error } = await db.auth.admin.updateUserById(userId, {
    app_metadata: { ...appMetadata, push_subscriptions: subs },
  });
  if (error) throw new Error(error.message);
  staffCache = null;
}

export async function saveStaffSubscription(userId: string, rawSubscription: any, userAgent?: string) {
  const sub = sanitizeSubscription(rawSubscription);
  if (!sub) throw new Error('Invalid push subscription');
  if (userAgent) sub.userAgent = userAgent.slice(0, 160);
  const current = await readSubscriptions(userId);
  if (!current) throw new Error('User not found');
  const next = [...current.subs.filter((s) => s.endpoint !== sub.endpoint), sub].slice(-MAX_SUBSCRIPTIONS_PER_USER);
  await writeSubscriptions(userId, current.appMetadata, next);
  return { devices: next.length };
}

export async function removeStaffSubscription(userId: string, endpoint: string) {
  const current = await readSubscriptions(userId);
  if (!current) return { devices: 0 };
  const next = current.subs.filter((s) => s.endpoint !== endpoint);
  if (next.length !== current.subs.length) await writeSubscriptions(userId, current.appMetadata, next);
  return { devices: next.length };
}

// ── Recipients ──────────────────────────────────────────────────────────────

type StaffTarget = { userId: string; subs: StoredPushSubscription[] };
let staffCache: { at: number; targets: StaffTarget[] } | null = null;

async function loadStaffTargets(): Promise<StaffTarget[]> {
  if (staffCache && Date.now() - staffCache.at < STAFF_CACHE_MS) return staffCache.targets;
  const db = supabaseAdminClient();
  const { data, error } = await db.from('users').select('id, role, status').in('role', STAFF_ROLES);
  if (error) {
    logger.warn('Could not load staff users for push', { err: error.message });
    return staffCache?.targets ?? [];
  }
  const activeIds = (data || [])
    .filter((u: any) => !INACTIVE_STATUSES.includes(String(u.status || '').toLowerCase()))
    .map((u: any) => String(u.id));
  const targets: StaffTarget[] = [];
  for (const userId of activeIds) {
    const current = await readSubscriptions(userId).catch(() => null);
    if (current?.subs.length) targets.push({ userId, subs: current.subs });
  }
  staffCache = { at: Date.now(), targets };
  return targets;
}

async function sendToTargets(targets: StaffTarget[], payload: Record<string, any>, options?: webpush.RequestOptions) {
  let sent = 0;
  const body = JSON.stringify(payload);
  for (const target of targets) {
    const expired: string[] = [];
    await Promise.all(
      target.subs.map(async (sub) => {
        try {
          await webpush.sendNotification(sub as unknown as PushSubscription, body, { TTL: 3600, urgency: 'high', ...options });
          sent += 1;
        } catch (err: any) {
          const status = Number(err?.statusCode || 0);
          if (status === 404 || status === 410) expired.push(sub.endpoint);
          else logger.warn('Push send failed', { status, err: err?.body || err?.message });
        }
      }),
    );
    for (const endpoint of expired) {
      await removeStaffSubscription(target.userId, endpoint).catch(() => undefined);
    }
  }
  return sent;
}

// ── Public senders ──────────────────────────────────────────────────────────

const lastPushByConversation = new Map<string, number>();

export async function notifyStaffOfInboundWhatsApp(params: {
  conversationId: string;
  senderName?: string | null;
  phoneNumber?: string | null;
  preview?: string | null;
  replyMode?: string | null;
}) {
  if (!isStaffPushConfigured()) return { sent: 0, skipped: 'not_configured' as const };

  const now = Date.now();
  const last = lastPushByConversation.get(params.conversationId) || 0;
  if (now - last < PER_CONVERSATION_COOLDOWN_MS) return { sent: 0, skipped: 'cooldown' as const };
  lastPushByConversation.set(params.conversationId, now);
  if (lastPushByConversation.size > 5000) {
    for (const [key, at] of lastPushByConversation) if (now - at > PER_CONVERSATION_COOLDOWN_MS) lastPushByConversation.delete(key);
  }

  const targets = await loadStaffTargets();
  if (!targets.length) return { sent: 0, skipped: 'no_devices' as const };

  const who = (params.senderName || '').trim() || (params.phoneNumber ? `+${String(params.phoneNumber).replace(/^\+/, '')}` : 'WhatsApp');
  const rawPreview = String(params.preview || '').trim();
  const preview = rawPreview.startsWith('[') && rawPreview.endsWith(']') ? `Sent a ${rawPreview.slice(1, -1)}` : rawPreview;
  const modeNote = params.replyMode === 'human' ? ' · waiting for staff' : '';

  const sent = await sendToTargets(targets, {
    title: `${who}${modeNote}`,
    body: (preview || 'New WhatsApp message').slice(0, 180),
    tag: `wa-${params.conversationId}`,
    url: `/staff/whatsapp?c=${encodeURIComponent(params.conversationId)}`,
  });
  return { sent };
}

export type StaffAlertKind = 'handoff' | 'urgent' | 'ai_failed' | 'new_employer' | 'new_agency';

const ALERT_PREFIX: Record<StaffAlertKind, string> = {
  handoff: 'Needs a person',
  urgent: 'URGENT',
  ai_failed: 'AI could not answer',
  new_employer: 'New employer',
  new_agency: 'New agency / partner',
};

/**
 * An alert that must not be lost to the 30-second inbound cooldown: hand-offs, AI failures,
 * new employers and agencies. Goes to every staff device with Alerts on (the owner chose no
 * named recipients; the inbox filters show employers and agencies). `userIds` narrows it.
 */
export async function notifyStaffAlert(params: {
  kind: StaffAlertKind;
  conversationId?: string | null;
  who?: string | null;
  body: string;
  userIds?: string[];
}) {
  if (!isStaffPushConfigured()) return { sent: 0, skipped: 'not_configured' as const };
  let targets = await loadStaffTargets();
  if (params.userIds?.length) {
    const only = new Set(params.userIds);
    targets = targets.filter((t) => only.has(t.userId));
  }
  if (!targets.length) return { sent: 0, skipped: 'no_devices' as const };
  if (params.conversationId) lastPushByConversation.set(params.conversationId, Date.now());

  const who = (params.who || '').trim();
  const sent = await sendToTargets(targets, {
    title: who ? `${ALERT_PREFIX[params.kind]} · ${who}` : ALERT_PREFIX[params.kind],
    body: params.body.slice(0, 180),
    tag: params.conversationId ? `wa-${params.conversationId}-${params.kind}` : `falisha-${params.kind}`,
    url: params.conversationId ? `/staff/whatsapp?c=${encodeURIComponent(params.conversationId)}` : '/staff/whatsapp',
  });
  return { sent };
}

export async function sendStaffTestNotification(userId: string) {
  if (!isStaffPushConfigured()) return { sent: 0, skipped: 'not_configured' as const };
  const current = await readSubscriptions(userId);
  if (!current?.subs.length) return { sent: 0, skipped: 'no_devices' as const };
  const sent = await sendToTargets([{ userId, subs: current.subs }], {
    title: 'Falisha Manpower Enterprises alerts are on',
    body: 'New WhatsApp messages will show here. Tap one to open the chat and reply.',
    tag: 'falisha-test',
    url: '/staff/whatsapp',
  });
  return { sent };
}
