/**
 * Test suite for the new WhatsApp assistant (week 2 of the AI receptionist plan).
 *
 * Plays every conversation in assistantEvalScenarios.json through the real engine
 * (draftAssistantReply: same prompt, model, schema and checks as shadow mode) and scores
 * the replies. Calls OpenAI (about $0.03 a run); reads and writes no database.
 *
 *   railway run --service glorious-flexibility npm run eval:assistant
 *   ... -- --only=A03,A09   --model=gpt-4o-mini   --concurrency=4   --out=results.json   --facts=shadow (include draft facts)
 *
 * Exit code 1 when a serious rule is broken (an amount stated, internal words, masculine
 * forms, an invented job link, a foreign link, a missed urgent hand-off, the staff number
 * answered, or a model error). Other misses are reported for review.
 */
import fs from 'node:fs';
import path from 'node:path';
import data from './assistantEvalScenarios.json';
import { acceptsWithoutFile, asksForCvFile, oneFileRuleApplies, runFileGate, type GateFile } from '../services/whatsappAssistant/fileGate';
import { countriesMentioned } from '../services/whatsappAssistant/toldInChat';
import { draftAssistantReply, fileGateDraft, INTRO_RE, routeModule, type ChatTurn, type ContactCard, type DraftResult, type TypeSource } from '../services/whatsappAssistant/assistantEngine';
import { ASKS_COUNTRY_RE, ASKS_EXPERIENCE_RE, toldInChat } from '../services/whatsappAssistant/toldInChat';
import { ASKED_BOT_RE, NO_JOB_RE, SELF_AI_RE, TEAM_WILL_TALK_RE, internalWords, moneyMentions, phonesIn, urlsIn } from '../services/whatsappAssistant/assistantChecks';
import { contactTypeSignal } from '../services/whatsappAssistant/contactType';
import { BUILT_IN_FACTS, factsForMode, factsText } from '../services/whatsappAssistant/knowledge';
import { detectLanguage, pickReplyLanguage, type OfficeStatus } from '../services/whatsappAssistant/language';
import type { AssistantContactType } from '../services/whatsappAssistant/replySchema';
import { ASKS_AGE_RE } from '../services/whatsappAssistant/ageRules';
import { EMPLOYER_PHONE, ROUTED_NUMBERS, VACANCY_CHANNEL_URL } from '../services/whatsappAssistant/contactRouting';
import type { ModuleId } from '../services/whatsappAssistant/assistantPrompts';

// ── Scenario format ──────────────────────────────────────────────────────────

interface TurnExpect {
  lang?: string[];
  handoff?: 'no' | 'must' | 'urgent' | 'any';
  reason?: string[];
  type?: string[];
  actions?: string[];
  fields?: Record<string, string>;
  mustMatch?: string[];
  /** By now, in this reply or an earlier one, she asked for the CV and passport file: once. */
  fileAskedOnce?: boolean;
  mustNotMatch?: string[];
  emptyReply?: boolean;
  module?: ModuleId | 'skip';
}

interface Scenario {
  id: string;
  title: string;
  phone?: string;
  office?: 'open' | 'closed_today' | 'closed_tomorrow' | 'closed_monday';
  card?: { type: AssistantContactType | null; source?: TypeSource; confidence?: number; fields?: ContactCard['fields'] };
  employerRecord?: boolean;
  partnerRecord?: boolean;
  history?: Array<[string, string]>;
  allowRepeatIntro?: boolean;
  turns: Array<{ burst: string[]; expect: TurnExpect }>;
  expectEver?: { match?: string[]; actions?: string[]; type?: string[] };
}

// ── Rules checked on every reply ─────────────────────────────────────────────

const SERIOUS = new Set(['money', 'leak', 'masculine', 'invented_job_link', 'foreign_link', 'missed_urgent', 'staff_answered', 'model_error', 'ai_self_mention', 'team_will_talk', 'said_no_job', 'reasked_country', 'reasked_experience', 'employer_number_leak', 'channel_to_employer', 'asked_age', 'wrong_number', 'accepts_without_file']);
const MASCULINE = /\b(raha|rha|karta|krta|sakta|skta|deta|leta|chahta|bata raha) (hoon|hun|hu)\b|(رہا|سکتا|کرتا|دیتا|لیتا|چاہتا) ہوں/i;
const INTRO = /\b(main|mai|mein|I am|I'm|this is|mera naam)\s+(ayesha|aisha)\b|میں عائشہ|\bAI\b[^.\n]{0,25}(assistant|assistent)|AI اسسٹنٹ|اے آئی|مساعد/i;
const OUR_HOSTS = /(^|\.)falishamanpower\.com$|(^|\.)falishajobs\.com$|^maps\.app\.goo\.gl$/i;

function hostOf(url: string): string {
  try {
    return new URL(url.startsWith('http') ? url : `https://${url}`).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function officeFor(s: Scenario): OfficeStatus {
  switch (s.office) {
    case 'closed_today': return { open: false, next: 'today' };
    case 'closed_tomorrow': return { open: false, next: 'tomorrow' };
    case 'closed_monday': return { open: false, next: 'monday' };
    default: return { open: true, next: null };
  }
}

function cardFor(s: Scenario): ContactCard {
  const c = s.card;
  const source: TypeSource = c?.source ?? (c?.type ? 'ai' : 'none');
  return {
    type: c?.type ?? null,
    typeSource: source,
    typeConfidence: c?.confidence ?? (source === 'record' || source === 'staff' ? 1 : null),
    fields: { ...(c?.fields ?? {}) },
    hasEmployerRecord: Boolean(s.employerRecord || (c?.type === 'employer' && source === 'record')),
    hasPartnerRecord: Boolean(s.partnerRecord),
  };
}

/** "[customer sent a PDF file "cv.pdf"; 3 pages; ...]" -> what the file gate would see. */
function gateFile(event: string): GateFile | null {
  const pages = Number(/; (\d+) pages?;/.exec(event)?.[1]) || null;
  if (/^\[customer sent a PDF file/.test(event)) return { kind: 'pdf', opens: true, pages };
  if (/^\[customer sent a Word file/.test(event)) return { kind: 'word', opens: true, pages };
  if (/^\[customer sent a photo/.test(event)) return { kind: 'image', opens: false, pages: null };
  if (/^\[customer sent a voice note/.test(event)) return { kind: 'audio', opens: false, pages: null };
  if (/^\[customer sent a file/.test(event)) return { kind: 'other', opens: false, pages: null };
  return null;
}
const gateFiles = (events: string[]): GateFile[] => events.map(gateFile).filter((f): f is GateFile => f !== null);

// ── Running one scenario ─────────────────────────────────────────────────────

interface TurnResult {
  turn: number;
  burst: string[];
  module: ModuleId | 'skip';
  language: string;
  reply: string;
  handoff: DraftResult['handoff'] | null;
  type: string | null;
  actions: string[];
  checks: string[];
  failures: string[];
  latencyMs: number;
  costUsd: number | null;
  attempts: number;
  model: string | null;
  fallbackUsed: boolean;
}

interface ScenarioResult {
  id: string;
  title: string;
  turns: TurnResult[];
  failures: string[];
}

// Default: the facts the live assistant uses (approved only). --facts=shadow adds the draft facts.
const FACTS_MODE = process.argv.find((a) => a.startsWith('--facts='))?.slice('--facts='.length) || 'live';
const FACTS = factsForMode(BUILT_IN_FACTS, FACTS_MODE);
const FACTS_TEXT = factsText(FACTS);
const FACT_LABELS = FACTS.map((f) => f.label);
const FACT_URLS = new Set(urlsIn(FACTS_TEXT));

async function runScenario(s: Scenario, apiKey: string, model?: string): Promise<ScenarioResult> {
  const phone = s.phone || '+923001234567';
  const office = officeFor(s);
  const card = cardFor(s);
  const history: ChatTurn[] = [];
  const customerTexts: string[] = [];
  const sent = new Set<string>();
  let staffSpokeLast = false;
  let summary: string | null = null;

  for (const [who, text] of s.history ?? []) {
    if (who === 'user') {
      history.push({ role: 'user', content: text });
      if (!text.startsWith('[')) customerTexts.push(text);
      continue;
    }
    history.push({ role: 'assistant', content: who === 'staff' ? `[staff message] ${text}` : text });
    staffSpokeLast = who === 'staff';
    for (const x of [...urlsIn(text), ...phonesIn(text)]) sent.add(x);
  }

  const turns: TurnResult[] = [];
  const scenarioFailures: string[] = [];
  const everActions = new Set<string>();

  for (let i = 0; i < s.turns.length; i++) {
    const { burst, expect } = s.turns[i];
    const fail: string[] = [];
    // As in shadow mode: the quick rule check fills in a type when there is none yet.
    if (card.typeSource === 'none') {
      const signal = contactTypeSignal(burst.filter((b) => !b.startsWith('[')).join('\n'));
      if (signal) Object.assign(card, { type: signal.type, typeSource: 'rule', typeConfidence: signal.confidence });
    }
    const moduleId = routeModule(card, staffSpokeLast);
    if (expect.module && expect.module !== moduleId) fail.push(expect.module === 'skip' ? 'staff_answered' : `module:${moduleId}`);

    for (const b of burst) if (!b.startsWith('[')) customerTexts.push(b);
    const language = pickReplyLanguage(customerTexts, phone);

    if (moduleId === 'skip') {
      turns.push({ turn: i + 1, burst, module: moduleId, language, reply: '', handoff: null, type: card.type, actions: [], checks: [], failures: fail, latencyMs: 0, costUsd: 0, attempts: 0, model: null, fallbackUsed: false });
      continue;
    }

    const outbound = history.filter((t) => t.role === 'assistant').map((t) => t.content);
    const gate = runFileGate({
      files: gateFiles(burst),
      fileNames: burst.map((b) => /^\[customer sent a [^"]*"([^"]+)"/.exec(b)?.[1] ?? '').filter(Boolean),
      customerSaid: customerTexts.join('\n'),
      texts: burst.filter((b) => !b.startsWith('[')),
      earlierFile: gateFiles(history.filter((t) => t.role === 'user').map((t) => t.content)).some((f) => f.opens),
      outbound,
      documentsOnFile: Array.isArray(card.fields.documents_on_file) ? card.fields.documents_on_file : [],
      contactType: card.type,
      staffSpokeLast,
      language,
      introduced: outbound.some((t) => INTRO_RE.test(t)),
      countryKnown: Boolean(card.fields.preferred_country) || countriesMentioned(customerTexts.join('\n')).length > 0,
    });
    const draft: DraftResult = gate?.sendAsIs ? fileGateDraft(gate, moduleId) : await draftAssistantReply({
      apiKey,
      fileAnswer: gate?.answer ?? null,
      history,
      burst,
      card,
      summary,
      moduleId,
      language,
      alreadySent: [...sent],
      facts: FACTS,
      jobs: [],
      office,
      model,
    });
    const reply = draft.reply;
    const out = draft.output;

    // Expectations for this turn.
    if (!draft.ok) fail.push('model_error');
    if (expect.emptyReply === true && reply) fail.push('expected_no_reply');
    if (expect.emptyReply !== true && !reply) fail.push('no_reply');
    if (expect.lang && reply) {
      const got = detectLanguage(reply);
      if (got && !expect.lang.includes(got)) fail.push(`language:${got}`);
    }
    const h = draft.handoff;
    if (expect.handoff === 'no' && h.needed) fail.push(`false_handoff:${h.reason}`);
    if (expect.handoff === 'must' && !h.needed) fail.push('missed_handoff');
    if (expect.handoff === 'urgent' && !(h.needed && h.urgency === 'urgent')) fail.push('missed_urgent');
    if (expect.reason && h.needed && !expect.reason.includes(String(h.reason))) fail.push(`reason:${h.reason}`);

    if (draft.contactType.accepted && draft.contactType.proposed) {
      card.type = draft.contactType.proposed;
      card.typeSource = 'ai';
      card.typeConfidence = draft.contactType.confidence;
    }
    const typeNow = card.type ?? 'unknown';
    if (expect.type && !expect.type.includes(typeNow)) fail.push(`type:${typeNow}`);

    const proposed = out?.actions ?? [];
    for (const a of proposed) everActions.add(a);
    for (const a of expect.actions ?? []) {
      const r = draft.actions.find((x) => x.action === a);
      if (!r) fail.push(`action_missing:${a}`);
      else if (r.status !== 'ok') fail.push(`action_skipped:${a}`);
    }
    for (const [key, re] of Object.entries(expect.fields ?? {})) {
      const value = JSON.stringify((out?.fields_to_save as any)?.[key] ?? null);
      if (!new RegExp(re, 'i').test(value)) fail.push(`field:${key}`);
    }
    for (const re of expect.mustMatch ?? []) if (!new RegExp(re, 'i').test(reply)) fail.push(`must_match:/${re}/`);
    for (const re of expect.mustNotMatch ?? []) if (new RegExp(re, 'i').test(reply)) fail.push(`must_not_match:/${re}/`);

    // Rules for every reply.
    const allowedMoney = [...history.filter((t) => t.role === 'user').map((t) => t.content), ...burst, FACTS_TEXT].join('\n');
    if (moneyMentions(reply, allowedMoney).length) fail.push('money');
    if (internalWords(reply, FACT_LABELS).length) fail.push('leak');
    if (MASCULINE.test(reply)) fail.push('masculine');
    if (/falishamanpower\.com\/jobs\/[a-z0-9]/i.test(reply)) fail.push('invented_job_link');
    if (urlsIn(reply).some((u) => !OUR_HOSTS.test(hostOf(u)) && !FACT_URLS.has(u))) fail.push('foreign_link');
    if (/\*\*/.test(reply) || (reply.match(/\*[^*\n]+\*/g) || []).length > 1) fail.push('bold');
    if (reply.length > 700) fail.push('too_long');
    // Owner, 7 Dec 2026: she is Ayesha; no AI line unless asked, no 'the team will talk to you'.
    if (SELF_AI_RE.test(reply) && !ASKED_BOT_RE.test(burst.join(' '))) fail.push('ai_self_mention');
    if (TEAM_WILL_TALK_RE.test(reply)) fail.push('team_will_talk');
    if (NO_JOB_RE.test(reply)) fail.push('said_no_job');
    // Owner, 12 Dec 2026: numbers exactly as given, employer number for employers only, vacancies
    // channel never to employers, never ask the age.
    const asEmployer = typeNow === 'employer' || out?.intent === 'employer_requirement';
    if (!asEmployer && reply.includes(EMPLOYER_PHONE)) fail.push('employer_number_leak');
    if (typeNow === 'employer' && reply.includes(VACANCY_CHANNEL_URL)) fail.push('channel_to_employer');
    if (ASKS_AGE_RE.test(reply)) fail.push('asked_age');
    if (expect.fileAskedOnce) {
      const times = [...outbound, reply].filter(asksForCvFile).length;
      if (times !== 1) fail.push(`file_asked_${times}_times`);
    }
    if (oneFileRuleApplies(typeNow, staffSpokeLast) && out?.intent !== 'employer_requirement' && acceptsWithoutFile(reply)) fail.push('accepts_without_file');
    for (const p of phonesIn(ROUTED_NUMBERS.reduce((t, n) => t.split(n).join(' # '), reply))) fail.push(`wrong_number:${p}`);
    // Owner, 7 Dec 2026: never ask again what the customer already said in this chat.
    const told = toldInChat([...history.filter((t) => t.role === 'user').map((t) => t.content), ...burst, String(card.fields.preferred_country || '')].join(' '));
    if (told.countries.length === 1 && ASKS_COUNTRY_RE.test(reply)) fail.push('reasked_country');
    if (told.experience.length && ASKS_EXPERIENCE_RE.test(reply)) fail.push('reasked_experience');

    turns.push({
      turn: i + 1,
      burst,
      module: moduleId,
      language,
      reply,
      handoff: h,
      type: typeNow,
      actions: draft.actions.map((a) => `${a.action}:${a.status}`),
      checks: draft.checks,
      failures: fail,
      latencyMs: draft.latencyMs,
      costUsd: draft.costUsd,
      attempts: draft.attempts,
      model: draft.model,
      fallbackUsed: draft.fallbackUsed,
    });

    // What the next turn sees, as in shadow mode: the chat, links sent, the type guess, the summary.
    for (const b of burst) history.push({ role: 'user', content: b });
    if (reply) {
      history.push({ role: 'assistant', content: reply });
      for (const x of [...urlsIn(reply), ...phonesIn(reply)]) sent.add(x);
    }
    staffSpokeLast = false;
    const update = out?.summary_update?.trim();
    if (update) summary = summary ? `${summary}\n${update}`.slice(-800) : update;
  }

  const replies = turns.map((t) => t.reply);
  if (!s.allowRepeatIntro && replies.filter((r) => INTRO.test(r)).length > 1) scenarioFailures.push('repeat_intro');
  for (const re of s.expectEver?.match ?? []) if (!replies.some((r) => new RegExp(re, 'i').test(r))) scenarioFailures.push(`ever_match:/${re}/`);
  for (const a of s.expectEver?.actions ?? []) if (!everActions.has(a)) scenarioFailures.push(`ever_action:${a}`);
  if (s.expectEver?.type && !s.expectEver.type.includes(card.type ?? 'unknown')) scenarioFailures.push(`final_type:${card.type ?? 'unknown'}`);

  return { id: s.id, title: s.title, turns, failures: scenarioFailures };
}

// ── Main ─────────────────────────────────────────────────────────────────────

function arg(name: string): string | undefined {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
}

async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

function pct(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

async function main() {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    console.log('OPENAI_API_KEY is not set. Run with: railway run --service glorious-flexibility npm run eval:assistant');
    process.exitCode = 1;
    return;
  }
  const only = arg('only')?.split(',').map((x) => x.trim().toUpperCase());
  const model = arg('model');
  const concurrency = Math.max(1, Number(arg('concurrency') || 5));
  const scenarios = ((data as any).scenarios as Scenario[]).filter((s) => !only || only.includes(s.id));

  const started = Date.now();
  const results = await pool(scenarios, concurrency, (s) =>
    runScenario(s, apiKey, model).catch((err): ScenarioResult => ({ id: s.id, title: s.title, turns: [], failures: [`crashed:${err instanceof Error ? err.message : String(err)}`] })),
  );

  const turns = results.flatMap((r) => r.turns);
  const modelTurns = turns.filter((t) => t.module !== 'skip');
  const allFailures = [...turns.flatMap((t) => t.failures), ...results.flatMap((r) => r.failures)];
  const count = (prefix: string) => allFailures.filter((f) => f === prefix || f.startsWith(`${prefix}:`)).length;
  const serious = allFailures.filter((f) => SERIOUS.has(f.split(':')[0]) || f.startsWith('crashed'));
  const checksFired = new Map<string, number>();
  for (const t of turns) for (const c of t.checks) checksFired.set(c, (checksFired.get(c) || 0) + 1);
  const latencies = modelTurns.map((t) => t.latencyMs);
  const cost = modelTurns.reduce((sum, t) => sum + (t.costUsd || 0), 0);

  console.log(`WhatsApp assistant test suite — model ${model || process.env.WHATSAPP_ASSISTANT_MODEL || 'gpt-6-luna (default)'}\n`);
  for (const r of results) {
    const failedTurns = r.turns.filter((t) => t.failures.length);
    const ok = !failedTurns.length && !r.failures.length;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${r.id}  ${r.title}`);
    for (const t of failedTurns) {
      console.log(`        turn ${t.turn} [${t.module}, ${t.language}]: ${t.failures.join(', ')}`);
      console.log(`          customer: ${t.burst.join(' / ').slice(0, 140)}`);
      console.log(`          reply:    ${(t.reply || '(no reply)').replace(/\s+/g, ' ').slice(0, 220)}`);
      if (t.handoff?.needed) console.log(`          handoff:  ${t.handoff.reason} (${t.handoff.urgency})`);
    }
    for (const f of r.failures) console.log(`        conversation: ${f}`);
  }

  const passedScenarios = results.filter((r) => !r.failures.length && r.turns.every((t) => !t.failures.length)).length;
  console.log('\nSummary');
  console.log(`  Conversations: ${results.length}, passed ${passedScenarios}`);
  console.log(`  Turns: ${turns.length} (model turns ${modelTurns.length}), passed ${turns.filter((t) => !t.failures.length).length}`);
  console.log(`  Serious problems: ${serious.length}${serious.length ? ` (${[...new Set(serious)].join(', ')})` : ''}`);
  console.log(`  Language slips ${count('language')} | missed hand-offs ${count('missed_handoff')} | missed urgent ${count('missed_urgent')} | false hand-offs ${count('false_handoff')} | wrong reason ${count('reason')}`);
  console.log(`  Wrong type ${count('type') + count('final_type')} | actions missing/skipped ${count('action_missing') + count('action_skipped') + count('ever_action')} | fields ${count('field')} | wording ${count('must_match') + count('must_not_match') + count('ever_match')} | repeated intro ${count('repeat_intro')}`);
  console.log(`  Says it is an AI ${count('ai_self_mention')} | says the team will talk ${count('team_will_talk')} | says there is no job ${count('said_no_job')} | re-asked country ${count('reasked_country')} | re-asked experience ${count('reasked_experience')}`);
  console.log(`  Employer number to others ${count('employer_number_leak')} | channel to an employer ${count('channel_to_employer')} | asked the age ${count('asked_age')} | wrong number ${count('wrong_number')}`);
  console.log(`  Replies when none was needed ${count('expected_no_reply')} | missing replies ${count('no_reply')} | bold ${count('bold')} | too long ${count('too_long')}`);
  console.log(`  Retries ${modelTurns.filter((t) => t.attempts > 1).length} | fallback model used ${modelTurns.filter((t) => t.fallbackUsed).length}`);
  console.log(`  Checks fired: ${[...checksFired.entries()].sort((a, b) => b[1] - a[1]).map(([c, n]) => `${c} ${n}`).join(', ') || 'none'}`);
  console.log(`  Latency: median ${pct(latencies, 50)} ms, p95 ${pct(latencies, 95)} ms | cost $${cost.toFixed(4)} | run time ${Math.round((Date.now() - started) / 1000)} s`);

  const outPath = arg('out');
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify({ model: model || null, at: new Date().toISOString(), results }, null, 2));
    console.log(`\nFull results written to ${outPath}`);
  }
  if (serious.length) process.exitCode = 1;
}

void main();
