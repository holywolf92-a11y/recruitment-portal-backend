/**
 * Message templates for the staff inbox: reads the templates of the WhatsApp Business Account
 * that owns the live number, works out which fields each one needs, and turns filled-in
 * fields into the `components` Meta expects (plus the text the candidate will see).
 */
import { AppError, ErrorType, createLogger } from '../utils/errorHandling';

const logger = createLogger('WhatsAppTemplates');
const GRAPH_BASE = 'https://graph.facebook.com/v20.0';

/**
 * The WhatsApp Business Account of the live number +92 330 0491387. Templates belong to the
 * account, not the number, so this must match WHATSAPP_PHONE_NUMBER_ID's account.
 */
const DEFAULT_WABA_ID = '2542546676157168';
const CACHE_MS = 5 * 60 * 1000;

export type TemplatePart = 'header' | 'body' | 'button';

/** One value staff fill in before sending, e.g. body {{1}} or the end of a link button. */
export type TemplateField = {
  /** Stable id used when sending: "body.1", "header.name", "button.0". */
  id: string;
  part: TemplatePart;
  /** Variable name: "1", "2"… or the named parameter. */
  key: string;
  label: string;
  example: string | null;
  /** For buttons: what kind of value is needed. */
  kind: 'text' | 'url_suffix' | 'coupon_code';
  /** For link buttons: the fixed start of the link (staff fill in only the end). */
  prefix?: string;
};

export type TemplateButton = { index: number; type: string; text: string; url?: string | null; phone?: string | null };

export type InboxTemplate = {
  id: string;
  name: string;
  language: string;
  status: string;
  category: string;
  parameterFormat: 'POSITIONAL' | 'NAMED';
  header: { format: string; text: string | null } | null;
  body: string;
  footer: string | null;
  buttons: TemplateButton[];
  fields: TemplateField[];
  /** Approved and possible to send from the inbox. */
  sendable: boolean;
  /** Why it can't be sent from here (not approved, media header, …). */
  reason: string | null;
};

let cache: { at: number; templates: InboxTemplate[] } | null = null;

export function templateAccountId(): string {
  return (process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || '').trim() || DEFAULT_WABA_ID;
}

const VARIABLE_RE = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

/** Variable names in the order they first appear ("Hello {{1}}, {{2}}" -> ["1", "2"]). */
function variablesIn(text: string | null | undefined): string[] {
  const out: string[] = [];
  for (const match of String(text ?? '').matchAll(VARIABLE_RE)) {
    if (!out.includes(match[1])) out.push(match[1]);
  }
  return out;
}

function exampleFor(component: any, key: string, index: number, part: 'header' | 'body'): string | null {
  const ex = component?.example;
  if (!ex) return null;
  const named = part === 'body' ? ex.body_text_named_params : ex.header_text_named_params;
  if (Array.isArray(named)) {
    const hit = named.find((p: any) => p?.param_name === key);
    if (hit?.example != null) return String(hit.example);
  }
  const positional = part === 'body' ? ex.body_text?.[0] : ex.header_text;
  if (Array.isArray(positional) && positional[index] != null) return String(positional[index]);
  return null;
}

function statusReason(status: string): string | null {
  switch (status) {
    case 'APPROVED': return null;
    case 'PENDING': return 'Waiting for Meta to approve it';
    case 'REJECTED': return 'Rejected by Meta';
    case 'PAUSED': return 'Paused by Meta (low quality)';
    case 'DISABLED': return 'Disabled by Meta';
    default: return `Not approved (${status.toLowerCase()})`;
  }
}

export function normalizeTemplate(raw: any): InboxTemplate {
  const components: any[] = Array.isArray(raw?.components) ? raw.components : [];
  const headerC = components.find((c) => c?.type === 'HEADER');
  const bodyC = components.find((c) => c?.type === 'BODY');
  const footerC = components.find((c) => c?.type === 'FOOTER');
  const buttonsC = components.find((c) => c?.type === 'BUTTONS');
  const status = String(raw?.status || 'UNKNOWN').toUpperCase();
  const fields: TemplateField[] = [];
  let reason = statusReason(status);

  const headerFormat = headerC ? String(headerC.format || 'TEXT').toUpperCase() : null;
  if (headerC && headerFormat === 'TEXT') {
    variablesIn(headerC.text).forEach((key, i) => fields.push({
      id: `header.${key}`, part: 'header', key, label: `Heading {{${key}}}`, example: exampleFor(headerC, key, i, 'header'), kind: 'text',
    }));
  } else if (headerC && !reason) {
    const kind = headerFormat!.toLowerCase();
    reason = `Has ${/^[aeiou]/.test(kind) ? 'an' : 'a'} ${kind} heading: send it from WhatsApp Manager`;
  }

  const body = String(bodyC?.text ?? '');
  variablesIn(body).forEach((key, i) => fields.push({
    id: `body.${key}`, part: 'body', key, label: `{{${key}}}`, example: exampleFor(bodyC, key, i, 'body'), kind: 'text',
  }));

  const buttons: TemplateButton[] = [];
  (Array.isArray(buttonsC?.buttons) ? buttonsC.buttons : []).forEach((b: any, index: number) => {
    const type = String(b?.type || '').toUpperCase();
    buttons.push({ index, type, text: String(b?.text ?? ''), url: b?.url ?? null, phone: b?.phone_number ?? null });
    if (type === 'URL' && variablesIn(b?.url).length) {
      const prefix = String(b.url).split('{{')[0];
      const full = Array.isArray(b?.example) ? String(b.example[0] ?? '') : '';
      const example = full ? (full.startsWith(prefix) ? full.slice(prefix.length) : full) : null;
      fields.push({
        id: `button.${index}`, part: 'button', key: String(index), label: `End of the "${b?.text}" link`, example, kind: 'url_suffix', prefix,
      });
    } else if (type === 'COPY_CODE') {
      const example = Array.isArray(b?.example) ? String(b.example[0] ?? '') : b?.example ? String(b.example) : null;
      fields.push({ id: `button.${index}`, part: 'button', key: String(index), label: 'Code to copy', example, kind: 'coupon_code' });
    } else if (type === 'OTP' && !reason) {
      reason = 'One-time-password templates are sent automatically, not from the inbox';
    }
  });
  if (!bodyC && !reason) reason = 'Has no message text';

  return {
    id: String(raw?.id ?? `${raw?.name}:${raw?.language}`),
    name: String(raw?.name ?? ''),
    language: String(raw?.language ?? 'en_US'),
    status,
    category: String(raw?.category || '').toUpperCase(),
    parameterFormat: String(raw?.parameter_format || '').toUpperCase() === 'NAMED' ? 'NAMED' : 'POSITIONAL',
    header: headerC ? { format: headerFormat!, text: headerFormat === 'TEXT' ? String(headerC.text ?? '') : null } : null,
    body,
    footer: footerC?.text ? String(footerC.text) : null,
    buttons,
    fields,
    sendable: !reason,
    reason,
  };
}

const STATUS_ORDER: Record<string, number> = { APPROVED: 0, PENDING: 1, PAUSED: 2 };

/** "uae_manpower_partnership_v2" -> { base: "uae_manpower_partnership", version: 2 }; no suffix = version 1. */
function templateVersion(name: string): { base: string; version: number } {
  const m = /^(.*)_v(\d+)$/.exec(name);
  return m ? { base: m[1], version: Number(m[2]) } : { base: name, version: 1 };
}

/**
 * Hides a template once Meta has approved a newer version of it (same base name and
 * language), so staff only see e.g. candidate_follow_up_v2 after it is approved.
 */
function withoutSuperseded(list: InboxTemplate[]): InboxTemplate[] {
  const newestApproved = new Map<string, number>();
  for (const t of list) {
    if (t.status !== 'APPROVED') continue;
    const { base, version } = templateVersion(t.name);
    const key = `${base}|${t.language}`;
    newestApproved.set(key, Math.max(newestApproved.get(key) ?? 0, version));
  }
  return list.filter((t) => {
    const { base, version } = templateVersion(t.name);
    return version >= (newestApproved.get(`${base}|${t.language}`) ?? 0);
  });
}

/** Templates the inbox can offer: every template except older versions of an approved newer one. */
export async function listInboxTemplates(opts?: { refresh?: boolean }): Promise<InboxTemplate[]> {
  return withoutSuperseded(await loadAllTemplates(opts));
}

/**
 * Name of the newest approved version of a template: "requested_link_notice" becomes
 * "requested_link_notice_v2" once Meta approves v2. Versions must take the same values.
 * Falls back to the given name when nothing newer is approved or the list can't be loaded.
 */
export async function newestApprovedTemplateName(name: string, language = 'en_US'): Promise<string> {
  try {
    const { base } = templateVersion(name);
    let best = { name, version: 0 };
    for (const t of await loadAllTemplates()) {
      if (t.status !== 'APPROVED' || t.language !== language) continue;
      const v = templateVersion(t.name);
      if (v.base === base && v.version > best.version) best = { name: t.name, version: v.version };
    }
    return best.name;
  } catch (error: any) {
    logger.warn('Could not check for a newer template version', { name, message: error?.message });
    return name;
  }
}

/** All templates of the business account (approved first), cached for a few minutes. */
async function loadAllTemplates(opts?: { refresh?: boolean }): Promise<InboxTemplate[]> {
  if (!opts?.refresh && cache && Date.now() - cache.at < CACHE_MS) return cache.templates;
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
  if (!accessToken) throw new AppError('WhatsApp credentials not configured', ErrorType.INTERNAL, 500);

  const fields = 'id,name,status,category,language,components,parameter_format';
  let url: string | null = `${GRAPH_BASE}/${templateAccountId()}/message_templates?fields=${fields}&limit=100`;
  const rows: any[] = [];
  for (let page = 0; url && page < 5; page++) {
    const res: globalThis.Response = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      logger.error('Failed to list templates', { status: res.status, message: data?.error?.message });
      throw new AppError(`Could not load templates from WhatsApp: ${data?.error?.message || res.status}`, ErrorType.EXTERNAL_SERVICE, 502);
    }
    rows.push(...(Array.isArray(data?.data) ? data.data : []));
    url = data?.paging?.next ?? null;
  }

  const templates = rows
    .map(normalizeTemplate)
    .filter((t) => t.name)
    .sort((a, b) =>
      (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9)
      || a.name.localeCompare(b.name)
      || a.language.localeCompare(b.language));
  cache = { at: Date.now(), templates };
  return templates;
}

export async function findInboxTemplate(name: string, language: string): Promise<InboxTemplate | null> {
  const match = (list: InboxTemplate[]) => list.find((t) => t.name === name && t.language === language) ?? null;
  return match(await listInboxTemplates()) ?? match(await listInboxTemplates({ refresh: true }));
}

/** Meta refuses parameters with new lines, tabs or more than 4 spaces in a row. */
function cleanParam(value: string): string {
  return value.replace(/[\r\n\t]+/g, ' ').replace(/ {4,}/g, '   ').trim();
}

function fill(text: string, part: TemplatePart, values: Record<string, string>): string {
  return text.replace(VARIABLE_RE, (whole, key) => values[`${part}.${key}`] ?? whole);
}

/**
 * Checks the filled-in fields and builds what Meta needs to send the template, plus the
 * text the candidate will see (stored in the inbox instead of "[template:name]").
 */
export function buildTemplateSend(template: InboxTemplate, rawValues: Record<string, unknown>) {
  if (!template.sendable) {
    throw new AppError(`This template can't be sent from the inbox: ${template.reason}`, ErrorType.VALIDATION, 400);
  }
  const values: Record<string, string> = {};
  const missing: string[] = [];
  for (const field of template.fields) {
    const value = cleanParam(String(rawValues?.[field.id] ?? ''));
    if (!value) missing.push(field.label);
    else if (value.length > 1000) throw new AppError(`${field.label} is too long`, ErrorType.VALIDATION, 400);
    values[field.id] = value;
  }
  if (missing.length) {
    throw new AppError(`Fill in: ${missing.join(', ')}`, ErrorType.VALIDATION, 400);
  }

  const named = template.parameterFormat === 'NAMED';
  const param = (field: TemplateField) => ({
    type: 'text',
    ...(named && field.part !== 'button' ? { parameter_name: field.key } : {}),
    text: values[field.id],
  });
  const components: any[] = [];
  const headerFields = template.fields.filter((f) => f.part === 'header');
  if (headerFields.length) components.push({ type: 'header', parameters: headerFields.map(param) });
  const bodyFields = template.fields.filter((f) => f.part === 'body');
  if (bodyFields.length) components.push({ type: 'body', parameters: bodyFields.map(param) });
  for (const field of template.fields.filter((f) => f.part === 'button')) {
    components.push(field.kind === 'coupon_code'
      ? { type: 'button', sub_type: 'copy_code', index: field.key, parameters: [{ type: 'coupon_code', coupon_code: values[field.id] }] }
      : { type: 'button', sub_type: 'url', index: field.key, parameters: [{ type: 'text', text: values[field.id] }] });
  }

  const bodyText = fill(template.body, 'body', values);
  const text = [
    template.header?.text ? `*${fill(template.header.text, 'header', values)}*` : null,
    bodyText,
    template.footer,
  ].filter(Boolean).join('\n\n');
  const buttons = template.buttons
    .filter((b) => b.text)
    .map((b) => ({ id: `${b.type.toLowerCase()}-${b.index}`, title: b.text }));

  // preview: for the chat list (the message text without heading or footer)
  return { components, text, preview: bodyText, buttons, values };
}
