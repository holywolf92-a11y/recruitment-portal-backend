/**
 * Offline tests for the new WhatsApp assistant's code side: the checks run on every reply,
 * the module router, how stored messages are shown to the model, and the contact card.
 * No network, no database. Runs as part of `npm run build`.
 *
 *   npm run test:assistant-checks
 */
import assert from 'node:assert/strict';
import {
  ASKED_BOT_RE,
  NO_JOB_RE,
  SAYS_NO_INFO_RE,
  workerInTrouble,
  SELF_AI_RE,
  TEAM_WILL_TALK_RE,
  checkActions,
  checkDraft,
  impliedActions,
  internalWords,
  isClosingMessage,
  moneyMentions,
  stripDisallowedLinksAndNumbers,
  type CheckInput,
} from '../services/whatsappAssistant/assistantChecks';
import { alreadySentIn, buildContextBlock, messageForModel, routeModule, staffToldIn, type ContactCard } from '../services/whatsappAssistant/assistantEngine';
import { cardFromRecords } from '../services/whatsappAssistant/assistantTurn';
import { assistantMode } from '../services/whatsappAssistant/assistantMode';
import { actionHelpers } from '../services/whatsappAssistant/assistantActions';
import zlib from 'node:zlib';
import { acceptsWithoutFile, asksForCvFile, completeFileAnswer, gateText, inspectFile, onlyAboutTheFile, pdfPageCount, realFileType, runFileGate, type GateFile, type GateInput } from '../services/whatsappAssistant/fileGate';
import { cvReaderTakes, fileAckText, fileKindOf, handoffNoticeText, officeOpensNote, passedOnNoticeText } from '../services/whatsappAssistant/messages';
import { BUILT_IN_FACTS, factsForMode, factsText } from '../services/whatsappAssistant/knowledge';
import { contactTypeSignal } from '../services/whatsappAssistant/contactType';
import { countriesMentioned, experienceMentioned, toldInChat, toldInChatLine } from '../services/whatsappAssistant/toldInChat';
import { detectLanguage, pickReplyLanguage } from '../services/whatsappAssistant/language';
import type { AssistantOutput } from '../services/whatsappAssistant/replySchema';
import { ageAdvice, ageAdviceForTurn, ageLimitText, ageStated, ASKS_AGE_RE } from '../services/whatsappAssistant/ageRules';
import {
  asksForVacancies,
  EMPLOYER_PHONE,
  MAIN_WHATSAPP,
  CV_WHATSAPP,
  OFFICE_ADDRESS,
  OFFICE_LANDLINE,
  routeAnswer,
  SAUDI_SERVICES_PHONE,
  VACANCY_CHANNEL_URL,
  channelLinkDue,
  writeNumbersExactly,
} from '../services/whatsappAssistant/contactRouting';

const results: Array<{ name: string; error?: string }> = [];
function test(name: string, fn: () => void) {
  try {
    fn();
    results.push({ name });
  } catch (err) {
    results.push({ name, error: err instanceof Error ? err.message : String(err) });
  }
}

const FACTS = factsText(factsForMode(BUILT_IN_FACTS, 'live'));

function output(partial: Partial<AssistantOutput> = {}): AssistantOutput {
  return {
    reply: 'Ji, main aapki madad kar sakti hoon.',
    reply_language: 'roman_urdu',
    contact_type: 'unknown',
    contact_type_confidence: 0.5,
    intent: 'other',
    fields_to_save: {
      full_name: null, trade: null, experience_years: null, preferred_countries: null, current_city: null, company_name: null,
      employer_country: null, employer_city: null, roles: null, salary_offered: null, start_date: null, agency_name: null,
      agency_licence: null, agency_wants: null,
    },
    actions: [],
    handoff: { needed: false, reason: null, urgency: 'normal', note_for_staff: null },
    buttons: [],
    summary_update: null,
    ...partial,
  };
}

function draftInput(out: AssistantOutput, extra: Partial<CheckInput> = {}): CheckInput {
  return {
    output: out,
    targetLanguage: 'roman_urdu',
    burstText: 'job chahiye',
    allowedMoneyText: `job chahiye\n${FACTS}`,
    factsText: FACTS,
    factLabels: BUILT_IN_FACTS.map((f) => f.label),
    alreadySent: [],
    ...extra,
  };
}

// ── Money ────────────────────────────────────────────────────────────────────

test('money: amounts with a currency or magnitude are caught', () => {
  assert.deepEqual(moneyMentions('Fees 50,000 rupees hai', ''), ['50,000 rupees']);
  assert.equal(moneyMentions('Rs 25000 lagenge', '').length, 1);
  assert.equal(moneyMentions('takreeban 2 lakh', '').length, 1);
  assert.equal(moneyMentions('It costs $500', '').length, 1);
  assert.equal(moneyMentions('Salary 1800 SAR', '').length, 1);
});

test('money: amounts the customer said may be repeated', () => {
  assert.deepEqual(moneyMentions('Salary 1800 SAR noted', 'Salary 1800 SAR plus accommodation'), []);
  assert.deepEqual(moneyMentions('Aap ne 50,000 rupees ka bataya', 'ek banday ne 50,000 maange hain'), []);
});

test('money: plain numbers are not amounts', () => {
  assert.deepEqual(moneyMentions('5 saal ka experience, 20 electricians, 6G welder', ''), []);
  assert.deepEqual(moneyMentions('Office 9am se 6pm tak', ''), []);
});

// ── Links and numbers ────────────────────────────────────────────────────────

test('links: foreign links are removed, ours and FACTS links stay', () => {
  const r = stripDisallowedLinksAndNumbers('Jobs: https://falishamanpower.com/jobs aur https://bit.ly/abc dekhein', FACTS);
  assert.deepEqual(r.removed, ['https://bit.ly/abc']);
  assert.ok(r.reply.includes('https://falishamanpower.com/jobs'));
  assert.ok(!r.reply.includes('bit.ly'));
  const map = stripDisallowedLinksAndNumbers('Map: https://maps.app.goo.gl/bA7XTJzFKaRb9BgB8', FACTS);
  assert.deepEqual(map.removed, []);
  assert.deepEqual(stripDisallowedLinksAndNumbers('Portal: https://www.falishajobs.com/login', FACTS).removed, []);
});

test('numbers: only phone numbers from FACTS stay', () => {
  const ok = stripDisallowedLinksAndNumbers('Employers: 03303333335, office 051-4927145-6 9am se 6pm', FACTS);
  assert.deepEqual(ok.removed, []);
  const bad = stripDisallowedLinksAndNumbers('Call 0300 1234567 for details', FACTS);
  assert.equal(bad.removed.length, 1);
  assert.ok(!bad.reply.includes('1234567'));
});

// ── Internal words and closings ──────────────────────────────────────────────

test('internal words are caught', () => {
  assert.deepEqual(internalWords('According to FACTS, fees vary'), ['FACTS']);
  assert.deepEqual(internalWords('See [FEE POLICY] for this', ['FEE POLICY']), ['FEE POLICY']);
  assert.deepEqual(internalWords('Ji, aapki CV mil gayi hai.'), []);
});

test('closing messages', () => {
  for (const t of ['ok shukriya', 'Thanks!', '👍', 'Ji', 'theek hai', 'JazakAllah']) assert.equal(isClosingMessage(t), true, t);
  for (const t of ['ok but when?', 'shukriya, interview kab hai', '', 'hello']) assert.equal(isClosingMessage(t), false, t);
});

// ── Actions ──────────────────────────────────────────────────────────────────

test('actions need their prerequisites', () => {
  const f = output().fields_to_save;
  const status = (o: AssistantOutput, card = {}) => checkActions(o, card).map((a) => `${a.action}:${a.status}`);
  assert.deepEqual(status(output({ actions: ['save_candidate'], fields_to_save: { ...f, full_name: 'Asif' } })), ['save_candidate:skipped']);
  assert.deepEqual(status(output({ actions: ['save_candidate'], fields_to_save: { ...f, full_name: 'Asif' } }), { trade: 'Electrician' }), ['save_candidate:ok']);
  assert.deepEqual(status(output({ actions: ['save_employer_lead'], fields_to_save: { ...f, roles: [{ trade: 'Electrician', quantity: 20 }] } })), ['save_employer_lead:ok']);
  assert.deepEqual(status(output({ actions: ['save_employer_lead'], fields_to_save: { ...f, roles: [{ trade: 'Electrician', quantity: null }] } })), ['save_employer_lead:skipped']);
  assert.deepEqual(status(output({ actions: ['save_agency_lead'] })), ['save_agency_lead:skipped']);
  assert.deepEqual(status(output({ actions: ['send_portal_link'] })), ['send_portal_link:skipped']);
  assert.deepEqual(status(output({ actions: ['send_portal_link'] }), { hasPartnerRecord: true }), ['send_portal_link:ok']);
  assert.deepEqual(status(output({ actions: ['send_job_matches'] }), { trade: 'Welder', jobsAvailable: false }), ['send_job_matches:skipped']);
  assert.deepEqual(status(output({ actions: ['save_candidate', 'save_candidate'] }), { name: 'A', trade: 'B' }), ['save_candidate:ok']);
});

test('code adds the save action when the details are there', () => {
  const f = output().fields_to_save;
  const employer = output({ fields_to_save: { ...f, roles: [{ trade: 'Heavy truck driver', quantity: 15 }] } });
  assert.deepEqual(impliedActions(employer, 'employer', {}), ['save_employer_lead']);
  assert.deepEqual(impliedActions({ ...employer, actions: ['save_employer_lead'] }, 'employer', {}), []);
  assert.deepEqual(impliedActions(employer, 'unknown', {}), []);
  assert.deepEqual(impliedActions(output({ fields_to_save: { ...f, agency_name: 'Zam Zam Overseas' } }), 'agency', {}), ['save_agency_lead']);
  assert.deepEqual(impliedActions(output({ fields_to_save: { ...f, full_name: 'Asif' } }), 'job_seeker', { trade: 'Electrician' }), ['save_candidate']);
  assert.deepEqual(impliedActions(output({ fields_to_save: { ...f, full_name: 'Asif', trade: 'Electrician' } }), 'candidate', {}), []);
});

// ── checkDraft ───────────────────────────────────────────────────────────────

test('checkDraft: an empty reply is fine only for a closing message', () => {
  const closing = checkDraft(draftInput(output({ reply: '' }), { burstText: 'ok shukriya' }));
  assert.deepEqual(closing.regenerate, []);
  assert.ok(closing.fired.includes('closing_no_reply'));
  const question = checkDraft(draftInput(output({ reply: '' }), { burstText: 'interview kab hai?' }));
  assert.ok(question.fired.includes('empty_reply'));
  assert.equal(question.regenerate.length, 1);
});

test('checkDraft: money asks for a new reply', () => {
  const r = checkDraft(draftInput(output({ reply: 'Visa fees 3 lakh hai.' })));
  assert.ok(r.fired.includes('money'));
  assert.ok(r.regenerate.length >= 1);
  assert.equal(r.money.length, 1);
});

test('checkDraft: wrong language asks for a new reply; greetings are tolerated', () => {
  const wrong = checkDraft(draftInput(output({ reply: 'Thank you, please send your CV when you can.' })));
  assert.ok(wrong.fired.some((c) => c.startsWith('language_english_not_roman_urdu')));
  const greeting = checkDraft(draftInput(output({ reply: 'Walaikum salam! How can I help you today?' }), { targetLanguage: 'english', burstText: 'Salam, I need a job' }));
  assert.deepEqual(greeting.fired.filter((c) => c.startsWith('language_')), []);
  const urdu = checkDraft(draftInput(output({ reply: 'جی، میں آپ کی بات ٹیم تک پہنچا رہی ہوں۔' }), { targetLanguage: 'urdu' }));
  assert.deepEqual(urdu.fired.filter((c) => c.startsWith('language_')), []);
});

test('checkDraft: long replies, buttons, repeated links', () => {
  const long = checkDraft(draftInput(output({ reply: `Ji ${'bohat lamba jawab hai '.repeat(40)}` })));
  assert.ok(long.fired.includes('too_long'));
  const buttons = checkDraft(draftInput(output({ buttons: ['Ek', 'Do', 'Teen', 'Chaar', 'Bohat lamba button ka naam'] })));
  assert.ok(buttons.fired.includes('buttons_trimmed'));
  assert.equal(buttons.buttons.length, 3);
  const link = 'https://falishamanpower.com/jobs';
  const repeated = checkDraft(draftInput(output({ reply: `Ji, jobs yahan hain: ${link}` }), { alreadySent: [link], burstText: 'acha theek hai' }));
  assert.ok(repeated.fired.includes('repeated_link'));
  const asked = checkDraft(draftInput(output({ reply: `Ji, jobs yahan hain: ${link}` }), { alreadySent: [link], burstText: 'link dobara bhej dein' }));
  assert.ok(!asked.fired.includes('repeated_link'));
});

test('checkDraft: Markdown bold becomes WhatsApp bold', () => {
  const r = checkDraft(draftInput(output({ reply: 'CV **cv@falishamanpower.com** par email kar dein.' })));
  assert.equal(r.reply, 'CV *cv@falishamanpower.com* par email kar dein.');
  assert.ok(r.fired.includes('markdown_bold_fixed'));
});

test('checkDraft: foreign links are removed before anything is saved', () => {
  const r = checkDraft(draftInput(output({ reply: 'Ji, form yahan bharein: https://forms.gle/xyz' })));
  assert.ok(r.fired.includes('removed_links_or_numbers'));
  assert.ok(!r.reply.includes('forms.gle'));
});

// ── Router ───────────────────────────────────────────────────────────────────

function card(type: ContactCard['type'], typeSource: ContactCard['typeSource'], typeConfidence: number | null = null): ContactCard {
  return { type, typeSource, typeConfidence, fields: {} };
}

test('router: one module per reply', () => {
  assert.equal(routeModule(card('staff', 'staff'), false), 'skip');
  assert.equal(routeModule(card('staff', 'staff'), true), 'skip');
  assert.equal(routeModule(card('candidate', 'record'), true), 'after_human');
  assert.equal(routeModule(card('candidate', 'record'), false), 'candidate');
  assert.equal(routeModule(card('employer', 'rule', 0.6), false), 'first_contact');
  assert.equal(routeModule(card('employer', 'rule', 0.8), false), 'employer');
  assert.equal(routeModule(card('job_seeker', 'ai', 0.9), false), 'job_seeker');
  assert.equal(routeModule(card('unknown', 'ai', 0.9), false), 'first_contact');
  assert.equal(routeModule(card(null, 'none'), false), 'first_contact');
});

// ── Stored messages as the model sees them ───────────────────────────────────

test('messages: files, voice notes, staff and templates become events', () => {
  assert.deepEqual(messageForModel({ direction: 'inbound', message_type: 'document', mime_type: 'application/pdf', file_name: 'cv.pdf', body: 'meri cv' }), {
    role: 'user',
    content: `[customer sent a PDF file "cv.pdf"; the team's system reads CVs automatically]\nmeri cv`,
  });
  assert.match(messageForModel({ direction: 'inbound', message_type: 'audio', mime_type: 'audio/ogg', body: '[voice note]' })!.content, /voice note; it could not be listened to/);
  assert.equal(messageForModel({ direction: 'outbound', body: 'Aapka test 12 December ko hai', sent_by_user_id: 'u1' })!.content, '[staff message] Aapka test 12 December ko hai');
  assert.equal(messageForModel({ direction: 'outbound', body: '[template: requested_link_notice] ...', is_template: true, template_name: 'requested_link_notice' })!.content, '[template message sent: requested_link_notice]');
  assert.equal(messageForModel({ direction: 'inbound', body: '[FALISHA_BRIDGE] internal' }), null);
  assert.equal(messageForModel({ direction: 'inbound', body: '[interactive]', tap: { button_reply: { title: 'Job seeker' } } })!.content, '[customer tapped the button "Job seeker"]');
  assert.equal(messageForModel({ direction: 'inbound', body: '[button]', btn: { text: 'Yes' } })!.content, '[customer tapped the button "Yes"]');
  assert.equal(messageForModel({ direction: 'inbound', body: '[interactive]' })!.content, '[customer tapped a menu button]');
  assert.equal(messageForModel({ direction: 'inbound', body: 'Job chahiye' })!.content, 'Job chahiye');
  assert.match(messageForModel({ direction: 'inbound', message_type: 'unsupported', body: '[unsupported]' })!.content, /cannot show here/);
  assert.equal(messageForModel({ direction: 'inbound', message_type: 'sticker', body: '[sticker]' })!.content, '[customer sent a sticker]');
  assert.equal(messageForModel({ direction: 'inbound', message_type: 'reaction', body: '[reaction]' }), null);
});

test('already sent: links and numbers from our side only', () => {
  const sent = alreadySentIn([
    { direction: 'inbound', body: 'https://example.com/customer-link' },
    { direction: 'ai', body: 'Jobs: https://falishamanpower.com/jobs' },
    { direction: 'outbound', body: 'Raja Abid: +92 330 333 3335', sent_by_user_id: 'u1' },
  ]);
  assert.deepEqual(sent, ['https://falishamanpower.com/jobs', '+92 330 333 3335']);
});

// ── Contact card ─────────────────────────────────────────────────────────────

test('card: staff choice beats records; records beat stored guesses', () => {
  const candidate = { role: 'candidate', name: 'Ali', cvReceived: true, passportReceived: false, position: 'Electrician' } as any;
  const staffSays = cardFromRecords(candidate, { contact_type: 'employer', contact_type_source: 'staff', contact_type_confidence: 1 });
  assert.equal(staffSays.type, 'employer');
  assert.equal(staffSays.typeSource, 'staff');
  const guess = cardFromRecords(candidate, { contact_type: 'job_seeker', contact_type_source: 'ai', contact_type_confidence: 0.9 });
  assert.equal(guess.type, 'candidate');
  assert.equal(guess.typeSource, 'record');
  assert.deepEqual(guess.fields.documents_on_file, ['CV']);
  assert.match(String(guess.fields.next_document), /passport/);
  const stranger = cardFromRecords({ role: null, name: null } as any, { contact_type: 'employer', contact_type_source: 'rule', contact_type_confidence: 0.8 });
  assert.equal(stranger.type, 'employer');
  assert.equal(stranger.typeSource, 'rule');
});

test('context block: module text, office closed, facts', () => {
  const block = buildContextBlock({
    language: 'english',
    alreadySent: [],
    moduleId: 'employer',
    card: card('employer', 'record', 1),
    summary: null,
    facts: factsForMode(BUILT_IN_FACTS, 'live'),
    jobs: [],
    office: { open: false, next: 'monday' },
  });
  assert.match(block, /# MODULE: employer\nThis is a company/);
  assert.match(block, /closed now; it opens on Monday at 9am/);
  assert.doesNotMatch(block, /team replies/, 'no promise of a reply in the office line');
  assert.match(block, /\[EMPLOYER CONTACT\] Employers who need manpower for abroad: 03303333335\./);
  assert.match(block, /\[PAYMENT SAFETY\]/);
});

test('facts: drafts only in shadow mode unless switched on', () => {
  const draft = { key: 'x_draft', label: 'X DRAFT', body: 'not confirmed', status: 'draft', source: 'built_in' } as const;
  const all = [...BUILT_IN_FACTS, draft];
  const before = process.env.WHATSAPP_ASSISTANT_DRAFT_FACTS;
  try {
    delete process.env.WHATSAPP_ASSISTANT_DRAFT_FACTS;
    assert.ok(!factsForMode(all, 'live').some((f) => f.key === 'x_draft'));
    assert.ok(factsForMode(all, 'shadow').some((f) => f.key === 'x_draft'));
    process.env.WHATSAPP_ASSISTANT_DRAFT_FACTS = 'on';
    assert.ok(factsForMode(all, 'live').some((f) => f.key === 'x_draft'));
  } finally {
    if (before === undefined) delete process.env.WHATSAPP_ASSISTANT_DRAFT_FACTS;
    else process.env.WHATSAPP_ASSISTANT_DRAFT_FACTS = before;
  }
  // Approved by the owner on 7 Dec 2026: all built-in facts are live.
  assert.equal(factsForMode(BUILT_IN_FACTS, 'live').length, BUILT_IN_FACTS.length);
});

// ── Language ─────────────────────────────────────────────────────────────────

test('language: names and places alone are not English; short Roman Urdu is caught', () => {
  assert.equal(detectLanguage('Muhammad Asif, Gujranwala'), null);
  assert.equal(detectLanguage('Muhammad Asif, Gujranwala', 'roman_urdu'), 'roman_urdu');
  assert.equal(detectLanguage('cv dobara bhejun?'), 'roman_urdu');
  assert.equal(detectLanguage('Hello sir mujhe Qatar mein job chahiye as a driver'), 'roman_urdu');
  assert.equal(detectLanguage('Hello, we need 20 electricians for Riyadh'), 'english');
  assert.equal(detectLanguage('Agency name is EuroStaff Solutions SRL'), 'english');
  assert.equal(detectLanguage('ویزا کی فیس کتنی ہے؟'), 'urdu');
  assert.equal(detectLanguage('السلام عليكم، أبحث عن عمل'), 'arabic');
  assert.equal(pickReplyLanguage(['Salam bhai job chahye', 'Muhammad Asif, Gujranwala'], '+923001234567'), 'roman_urdu');
  assert.equal(pickReplyLanguage(['Hello'], '+971501234567'), 'english');
});

test('quick type rule: employers and agencies', () => {
  assert.equal(contactTypeSignal('humein dubai ke liye 10 cleaners chahiye apni company ke liye')?.type, 'employer');
  assert.equal(contactTypeSignal('hamein 25 drivers chahiye')?.type, 'employer');
  assert.equal(contactTypeSignal('Hello, we need 20 electricians and 10 plumbers for Riyadh')?.type, 'employer');
  assert.equal(contactTypeSignal('we are a licensed OEP from Lahore')?.type, 'agency');
  assert.equal(contactTypeSignal('mujhe dubai mein driver ki job chahiye'), null);
  assert.equal(contactTypeSignal('main electrician hoon 5 saal ka experience hai'), null);
});

test('mode switch: off by default; pilot means live', () => {
  const before = process.env.WHATSAPP_ASSISTANT_MODE;
  try {
    delete process.env.WHATSAPP_ASSISTANT_MODE;
    assert.equal(assistantMode(), 'off');
    for (const [raw, mode] of [['shadow', 'shadow'], [' LIVE ', 'live'], ['pilot', 'live'], ['off', 'off'], ['yes', 'off']] as const) {
      process.env.WHATSAPP_ASSISTANT_MODE = raw;
      assert.equal(assistantMode(), mode, raw);
    }
  } finally {
    if (before === undefined) delete process.env.WHATSAPP_ASSISTANT_MODE;
    else process.env.WHATSAPP_ASSISTANT_MODE = before;
  }
});

test('hand-off notices: say it was passed on, never promise a reply', () => {
  const open = { open: true, next: null } as const;
  const sunday = { open: false, next: 'monday' } as const;
  for (const lang of ['roman_urdu', 'english', 'urdu'] as const) {
    const plain = passedOnNoticeText(lang, open);
    assert.doesNotMatch(plain, /reply|jawab|جواب/i, `${lang}: no promise of a reply`);
    assert.equal(officeOpensNote(lang, open), null);
    const closed = passedOnNoticeText(lang, sunday);
    assert.ok(closed.startsWith(plain) && closed.length > plain.length, `${lang}: closed adds the opening time`);
    assert.doesNotMatch(officeOpensNote(lang, sunday)!, /reply|jawab|جواب/i);
  }
  assert.match(passedOnNoticeText('english', sunday), /Monday at 9am/);
});

test('actions: only empty fields are filled; roles become text', () => {
  const { fillEmpty, rolesText } = actionHelpers;
  assert.deepEqual(
    fillEmpty({ company_name: 'Al Noor', country: '', city: null, quantity: '5' }, { company_name: 'Other', country: 'UAE', city: 'Dubai', quantity: '9', comments: null }),
    { country: 'UAE', city: 'Dubai' },
  );
  assert.deepEqual(rolesText({ roles: [{ trade: 'Driver', quantity: 10 }, { trade: 'Cleaner', quantity: 5 }] } as any), { professions: '10 Driver, 5 Cleaner', quantity: '15' });
  assert.deepEqual(rolesText({ roles: [{ trade: 'Mason', quantity: null }] } as any), { professions: 'Mason', quantity: null });
  assert.deepEqual(rolesText({ roles: [] } as any), { professions: null, quantity: null });
});

test('Ayesha: no AI line unless asked; no "the team will talk to you"', () => {
  assert.ok(SELF_AI_RE.test('Main Falisha Manpower Enterprises ki AI assistant hoon.'));
  assert.ok(SELF_AI_RE.test("I'm Falisha's virtual assistant."));
  assert.ok(!SELF_AI_RE.test('Office Assistant aur Assistant Electrician ki jobs hain.'), 'job titles are fine');
  assert.ok(!SELF_AI_RE.test('Ji bot shukriya, main Ayesha hoon.'), 'Roman Urdu "bot" means "very"');
  assert.ok(ASKED_BOT_RE.test('Are you a real person or a bot?'));
  assert.ok(ASKED_BOT_RE.test('aap insaan ho?'));
  assert.ok(TEAM_WILL_TALK_RE.test('Zaroorat par team bhi madad kar sakti hai.'));
  assert.ok(TEAM_WILL_TALK_RE.test('The team will reply to you here.'));
  assert.ok(!TEAM_WILL_TALK_RE.test("I've passed your message on to the Falisha office."));

  const base = { targetLanguage: 'roman_urdu' as const, allowedMoneyText: '', factsText: FACTS, factLabels: [], alreadySent: [] };
  const intro = checkDraft({ ...base, output: output({ reply: 'Walaikum assalam ji, main Falisha ki AI assistant hoon. Aapko kya chahiye?' }), burstText: 'salam' });
  assert.ok(intro.fired.includes('ai_self_mention') && intro.regenerate.length > 0);
  const asked = checkDraft({ ...base, targetLanguage: 'english', output: output({ reply: "I'm Ayesha, Falisha's virtual assistant. How can I help?" }), burstText: 'are you a bot?' });
  assert.ok(!asked.fired.includes('ai_self_mention'), 'allowed when the customer asks');
  const named = checkDraft({ ...base, output: output({ reply: 'Walaikum assalam ji, main Ayesha, Falisha Manpower Enterprises se. Aapko kya chahiye?' }), burstText: 'salam' });
  assert.ok(!named.fired.includes('ai_self_mention') && !named.fired.includes('team_will_talk'));
});

test('live hand-off notices never say someone will reply', () => {
  const before = process.env.WHATSAPP_ASSISTANT_MODE;
  try {
    process.env.WHATSAPP_ASSISTANT_MODE = 'live';
    for (const reason of ['asked_for_person', 'fees', 'employer_commercial', 'ai_failed'] as const) {
      for (const lang of ['roman_urdu', 'english', 'urdu'] as const) {
        const text = handoffNoticeText(reason, lang, { open: false, next: 'monday' });
        assert.doesNotMatch(text, /will reply|reply to you|jawab de(n|in)?ge|jawab degi|جواب دیں گے|جواب دے گی/i, `${reason}/${lang}`);
        assert.ok(!TEAM_WILL_TALK_RE.test(text), `${reason}/${lang} trips the team-will-talk check`);
      }
    }
  } finally {
    if (before === undefined) delete process.env.WHATSAPP_ASSISTANT_MODE;
    else process.env.WHATSAPP_ASSISTANT_MODE = before;
  }
});

test('no promise that the team or office will confirm or tell them', () => {
  for (const said of [
    'The team will confirm this for you.',
    'Our office will let you know soon.',
    'Team aapko batayegi.',
    'Office aapko bata dega... hamari team confirm karegi.',
    'Hamari team aapse rabta karegi.',
    'A consultant will contact you with the next step.',
  ]) assert.ok(TEAM_WILL_TALK_RE.test(said), said);
  for (const fine of [
    'Abhi office band hai; office Monday subah 9 baje khulega.',
    'Fees depend on the job category, so only the office can confirm the exact amount.',
    'Main aapko bata rahi hoon: office Rawalpindi mein hai.',
    "I don't have that detail right now; I've noted your question for the office.",
  ]) assert.ok(!TEAM_WILL_TALK_RE.test(fine), fine);
});

test('never say there is no job (owner, 7 Dec)', () => {
  for (const said of [
    "I don't have a matching listing here; you can check current openings online.",
    'There are no openings for drivers in Japan right now.',
    'We have no jobs available in Russia at the moment.',
    'Abhi koi job nahi hai Russia ke liye.',
    'Maazrat, jobs abhi available nahi hain.',
    'Qatar ke liye plumber ki koi matching vacancy abhi listed nahi hai.',
    'Filhal koi munasib job nahi hai.',
  ]) assert.ok(NO_JOB_RE.test(said), said);
  for (const fine of [
    "Noted: bike rider (5 years) and telemarketing (3 years), Russia. We'll update you when a suitable job comes up. Please send your CV here.",
    'No job is guaranteed, but your profile is saved.',
    'Aapki profile abhi kisi job se match nahi hui.',
    'Koi job guarantee nahi hoti, lekin aapki details note ho gayi hain.',
    "If you don't have a CV, that's fine.",
    'No problem, aap CV baad mein bhej dein.',
  ]) assert.ok(!NO_JOB_RE.test(fine), fine);
  const base = { targetLanguage: 'english' as const, allowedMoneyText: '', factsText: FACTS, factLabels: [], alreadySent: [] };
  const r = checkDraft({ ...base, burstText: 'Russia, bike rider', output: output({ reply: "I don't have a matching listing here. Which city are you in?" }) });
  assert.ok(r.fired.includes('said_no_job') && r.regenerate.some((t) => /no job/i.test(t)));
});

test('Arabic "helping you" is not "I am an assistant"', () => {
  assert.ok(!SELF_AI_RE.test('مرحباً، أنا عائشة من شركة فليشا مان باور إنتربرايزز. يسعدني مساعدتكم في توظيف 15 سائق.'));
  assert.ok(SELF_AI_RE.test('أنا مساعدة افتراضية لشركة فليشا.'));
  assert.ok(SELF_AI_RE.test('أنا ذكاء اصطناعي.'));
});

test('told in chat: country and years are found and never asked again', () => {
  const said = "Hello Falisha Manpower\nAssalam-o-Alaikum\nRussia work permit?\nTelemarketing\nBike rider\nBike rider 5 years and telemarketing 3 years";
  assert.deepEqual(toldInChat(said), { countries: ['Russia'], experience: ['5 years', '3 years'] });
  assert.deepEqual(countriesMentioned('mujhe saudia ya dubai jana hai'), ['Saudi Arabia', 'UAE']);
  assert.deepEqual(countriesMentioned('Uk thanks, Pakistan se hoon, bharosa hai'), [], 'ok-as-uk, home country and Urdu word inside a word');
  assert.deepEqual(countriesMentioned('مجھے روس جانا ہے'), ['Russia']);
  assert.deepEqual(countriesMentioned('مجھ پر بھروسہ کریں'), []);
  assert.deepEqual(experienceMentioned('meri umar 25 saal hai, 4 saal ka experience'), ['4 saal']);
  assert.deepEqual(experienceMentioned('I am 30 years old'), []);
  assert.equal(toldInChatLine({ countries: [], experience: [] }), null);
  assert.match(String(toldInChatLine(toldInChat(said))), /country: Russia \| experience: 5 years, 3 years/);

  const base = { targetLanguage: 'english' as const, allowedMoneyText: '', factsText: FACTS, factLabels: [], alreadySent: [] };
  const reask = checkDraft({ ...base, burstText: 'Bike rider 5 years and telemarketing 3 years', customerSaid: said, output: output({ reply: 'Thank you. Which country do you prefer for work?' }) });
  assert.ok(reask.fired.includes('reasked_country') && reask.regenerate.some((t) => /Russia/.test(t)));
  const years = checkDraft({ ...base, burstText: 'Russia', customerSaid: said, output: output({ reply: 'How many years of experience do you have?' }) });
  assert.ok(years.fired.includes('reasked_experience'));
  const fine = checkDraft({ ...base, burstText: 'Bike rider 5 years', customerSaid: said, output: output({ reply: "Noted: Russia, bike rider (5 years) and telemarketing (3 years). We'll update you when a suitable job comes up. Please send your CV here." }) });
  assert.ok(!fine.fired.some((c) => c.startsWith('reasked')) && !fine.fired.includes('said_no_job'));
  const twoCountries = checkDraft({ ...base, burstText: 'Saudi ya Qatar', customerSaid: 'Saudi ya Qatar', output: output({ reply: 'Ji, aap kis mulk ko pehle chahte hain?' }) });
  assert.ok(!twoCountries.fired.includes('reasked_country'), 'a real choice between two countries may be asked');
});

// ── Owner's routing, vacancies and eligibility (12 Dec 2026) ─────────────────

test('routing values are exactly what the owner gave', () => {
  assert.equal(OFFICE_LANDLINE, '051-4927145-6');
  assert.equal(EMPLOYER_PHONE, '03303333335');
  assert.equal(SAUDI_SERVICES_PHONE, '03451897011');
  assert.equal(CV_WHATSAPP, '03300491387');
  assert.equal(MAIN_WHATSAPP, '03300491386');
  assert.equal(OFFICE_ADDRESS, 'Umer Farooq Plaza, Murree Road, Office No. 10, 11 & 12, Rawalpindi');
  assert.equal(VACANCY_CHANNEL_URL, 'https://whatsapp.com/channel/0029Vb8jCt97YScug8d2mq12');
  for (const value of [OFFICE_LANDLINE, EMPLOYER_PHONE, SAUDI_SERVICES_PHONE, CV_WHATSAPP, MAIN_WHATSAPP, OFFICE_ADDRESS, VACANCY_CHANNEL_URL, 'cv@falishamanpower.com', 'www.falishamanpower.com', 'OEP/HRD/4035/RWP']) {
    assert.ok(FACTS.includes(value), value);
  }
  assert.doesNotMatch(FACTS, /Raja Abid|\+92/);
});

test('numbers: any spelling of ours becomes the owner\'s spelling; others are untouched', () => {
  for (const said of ['+92 330 333 3335', '+923303333335', '0330-3333335', '0092 330 3333335', '۰۳۳۰۳۳۳۳۳۳۵']) assert.equal(writeNumbersExactly(said), '03303333335', said);
  for (const said of ['051-4927145', '0514927145', '+92 51 4927145', '051 4927145-6', '051-4927145/6', '051-4927145-6']) assert.equal(writeNumbersExactly(said), '051-4927145-6', said);
  assert.equal(writeNumbersExactly('03300491386 aur 03300491387'), '03300491386 aur 03300491387', 'the two 0330 numbers are never mixed up');
  assert.equal(writeNumbersExactly('0300 1234567, CNIC 35202-1234567-1'), '0300 1234567, CNIC 35202-1234567-1');
  const kept = checkDraft(draftInput(output({ reply: 'Fees ke liye 051-4927145-6 9am se 6pm call karein, aur CV +92 330 0491387 par.' }), { burstText: 'fees?' }));
  assert.equal(kept.reply, 'Fees ke liye 051-4927145-6 9am se 6pm call karein, aur CV 03300491387 par.');
  assert.ok(!kept.fired.includes('removed_links_or_numbers') && !kept.fired.includes('money'));
  const urdu = checkDraft(draftInput(output({ reply: 'فیس کے لیے آفس 051-4927145-6 پر کال کریں۔' }), { targetLanguage: 'urdu', burstText: 'فیس؟' }));
  assert.ok(urdu.reply.includes('\u200E051-4927145-6\u200E'), 'kept left to right inside Urdu');
});

test('employer number: employers only', () => {
  const says = 'Is ke liye 03303333335 par rabta karein.';
  const seeker = checkDraft(draftInput(output({ reply: says, contact_type: 'job_seeker' })));
  assert.ok(seeker.fired.includes('employer_number_to_others') && seeker.regenerate.length > 0 && !seeker.reply.includes(EMPLOYER_PHONE));
  const agency = checkDraft(draftInput(output({ reply: says, contact_type: 'agency', intent: 'employer_requirement' })));
  assert.ok(!agency.reply.includes(EMPLOYER_PHONE));
  const employer = checkDraft(draftInput(output({ reply: says, contact_type: 'employer', intent: 'employer_requirement' }), { burstText: '10 cleaners chahiye' }));
  assert.ok(employer.reply.includes(EMPLOYER_PHONE) && !employer.missing);
  const candidateHiring = checkDraft(draftInput(output({ reply: says, contact_type: 'candidate', intent: 'employer_requirement' }), { cardType: 'candidate', cardTypeFinal: true }));
  assert.ok(candidateHiring.reply.includes(EMPLOYER_PHONE), 'a registered candidate who wants to hire for their own company');
});

test('employer number: given once, never forgotten', () => {
  const thanks = output({ reply: 'Shukriya, aapki company ka naam kya hai?', contact_type: 'employer', intent: 'employer_requirement' });
  assert.equal(checkDraft(draftInput(thanks, { burstText: '10 cleaners chahiye' })).missing, 'employer');
  assert.equal(checkDraft(draftInput(thanks, { burstText: 'Dubai', alreadySent: ['+92 330 333 3335'] })).missing, null, 'already sent, even in the old spelling');
});

test('vacancies: candidates get the channel, employers never do', () => {
  for (const said of ['koi job hai?', 'Salam bhai job chahye', 'any vacancies?', 'Is there any job in Japan for drivers?', 'jobs ki list kahan dekhun? link bhej dein', 'romania ki job hai?', 'کوئی نوکری ہے؟', 'مجھے ڈرائیور کی نوکری چاہیے', 'kaam chahiye', 'koi job hai ya nahi?']) {
    assert.ok(asksForVacancies(said), said);
  }
  for (const said of ['mujhe ab job nahi chahiye', 'electrician hoon 5 saal ka experience hai', 'office kahan hai', 'I am not looking for a job', 'mera status kya hai']) assert.ok(!asksForVacancies(said), said);

  const ask = output({ reply: 'Ji, aap kis trade mein kaam karte hain?', contact_type: 'job_seeker', intent: 'job_search' });
  assert.equal(checkDraft(draftInput(ask, { burstText: 'koi job hai?', channelLink: 'asked' })).missing, 'vacancies');
  assert.equal(checkDraft(draftInput(ask, { burstText: 'electrician hoon 5 saal', channelLink: 'first' })).missing, 'vacancies');
  assert.equal(checkDraft(draftInput(ask, { burstText: 'electrician hoon 5 saal', channelLink: null })).missing, null);
  assert.equal(checkDraft(draftInput(output({ reply: 'Ji, CV yahin bhej dein.', contact_type: 'job_seeker', intent: 'cv_or_documents' }), { burstText: 'cv kahan bhejun?', channelLink: 'first' })).missing, null, 'a routing question gets only its answer');

  // Every job seeker gets it once, and again when they ask again.
  const link = `Vacancies: ${VACANCY_CHANNEL_URL}`;
  assert.equal(channelLinkDue('electrician hoon', []), 'first');
  assert.equal(channelLinkDue('electrician hoon', [link, 'a', 'b', 'c']), null);
  assert.equal(channelLinkDue('koi job hai?', [link, 'a', 'b', 'c']), 'asked');
  assert.equal(channelLinkDue('koi job hai?', ['a', link]), null, 'just sent');
  assert.equal(channelLinkDue('channel ka link dobara bhej dein, job dekhni hai', ['a', link]), 'asked');
  const employer = checkDraft(draftInput(output({ reply: `Ji: ${VACANCY_CHANNEL_URL}`, contact_type: 'employer' }), { burstText: '10 workers chahiye' }));
  assert.ok(employer.fired.includes('channel_to_employer') && !employer.reply.includes('whatsapp.com'));
  const seeker = checkDraft(draftInput(output({ reply: `Ji, vacancies yahan dekhein: ${VACANCY_CHANNEL_URL}`, contact_type: 'job_seeker', intent: 'job_search' })));
  assert.ok(seeker.reply.includes(VACANCY_CHANNEL_URL) && !seeker.missing && !seeker.regenerate.length);

  // Seen in a test run: the channel link given as the place to send a CV.
  const mixedUp = checkDraft(draftInput(output({ reply: `Please send your CV here in this chat: ${VACANCY_CHANNEL_URL}`, contact_type: 'job_seeker', intent: 'job_search' }), { burstText: 'any vacancies?' }));
  assert.ok(mixedUp.fired.includes('channel_as_cv_place') && mixedUp.regenerate.length && !mixedUp.reply.includes(VACANCY_CHANNEL_URL));
  const twoSentences = checkDraft(draftInput(output({ reply: `You can see our vacancies on our WhatsApp channel: ${VACANCY_CHANNEL_URL} . Please send your CV here in this chat.`, contact_type: 'job_seeker', intent: 'job_search' }), { burstText: 'any vacancies?' }));
  assert.ok(!twoSentences.fired.includes('channel_as_cv_place') && twoSentences.reply.includes(VACANCY_CHANNEL_URL));
});

test('an employer asking about charges gets the employer number, not the landline', () => {
  const ask = { burstText: 'What is your service charge per worker?', cardType: 'employer' as const, cardTypeFinal: true, targetLanguage: 'english' as const };
  const wrong = checkDraft(draftInput(output({ reply: 'For fees and expenses, please call our office on 051-4927145-6.', contact_type: 'employer', intent: 'fees_or_payment' }), ask));
  assert.ok(wrong.fired.includes('landline_to_employer') && wrong.missing === 'employer' && wrong.regenerate.length);
  const right = checkDraft(draftInput(output({ reply: 'For charges, please contact 03303333335.', contact_type: 'employer', intent: 'fees_or_payment' }), ask));
  assert.ok(!right.missing && !right.regenerate.length);
});

test('a Word CV is handled like a PDF: never "send it as a PDF"', () => {
  const doc = (file_name: string, mime_type = '') => ({ message_type: 'document', mime_type, file_name });
  for (const name of ['cv.docx', 'CV.DOC']) assert.equal(fileKindOf(doc(name)), 'word', name);
  // Owner, 12 Dec 2026: PDF, .doc and .docx only.
  for (const name of ['cv.rtf', 'cv.odt', 'cv.txt', 'cv.xlsx', 'cv.pptx', 'cv.html', 'cv.pages', 'cv.docm', 'cv.zip']) {
    assert.equal(fileKindOf({ message_type: 'document', mime_type: 'application/octet-stream', file_name: name }), 'other', name);
  }
  assert.equal(fileKindOf({ message_type: 'document', mime_type: 'application/rtf', file_name: null }), 'other');
  assert.equal(fileKindOf({ message_type: 'document', mime_type: 'application/msword', file_name: 'cv.rtf' }), 'other');
  assert.equal(fileKindOf({ message_type: 'document', mime_type: 'application/rtf', file_name: 'cv.doc' }), 'word');
  assert.equal(fileKindOf(doc('cv', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')), 'word');
  assert.equal(fileKindOf(doc('cv.pdf', 'application/pdf')), 'pdf');
  // The CV reader does not read OpenDocument files.
  assert.equal(fileKindOf(doc('cv.odt', 'application/vnd.oasis.opendocument.text')), 'other');

  for (const lang of ['roman_urdu', 'english', 'urdu'] as const) {
    assert.equal(fileAckText('word', lang), fileAckText('pdf', lang));
    assert.ok(!/pdf|پی ڈی ایف/i.test(fileAckText('word', lang)), lang);
  }
  const seen = messageForModel({ id: '1', direction: 'inbound', body: '[document]', ...doc('cv.docx') } as any);
  assert.match(String(seen?.content), /Word file "cv\.docx".*reads CVs automatically/);
  assert.ok(!/PDF/.test(String(seen?.content)));

  for (const type of [null, 'unknown', 'job_seeker', 'candidate']) assert.ok(cvReaderTakes('word', type), String(type));
  // An employer's demand letter is not a CV: staff must still see it. PDFs stay as they were.
  for (const type of ['employer', 'agency', 'partner', 'other']) assert.ok(!cvReaderTakes('word', type) && cvReaderTakes('pdf', type), type);
  for (const kind of ['image', 'audio', 'video', 'other', null] as const) assert.ok(!cvReaderTakes(kind, 'candidate'), String(kind));
});

// ── File gate (owner's flow, 12 Dec 2026) ────────────────────────────────────

const pdfOf = (pages: number) =>
  Buffer.from(`%PDF-1.4\n1 0 obj <</Type /Pages /Count ${pages} /Kids []>> endobj\n${Array.from({ length: pages }, (_, i) => `${i + 2} 0 obj <</Type /Page /Parent 1 0 R>> endobj`).join('\n')}\n%%EOF`, 'latin1');

test('file gate: looks inside the file, not at its name', () => {
  assert.equal(realFileType(pdfOf(1)), 'pdf');
  assert.equal(realFileType(Buffer.from('{\\rtf1 hello')), 'word');
  assert.equal(realFileType(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1])), 'word');
  assert.equal(realFileType(Buffer.from('PK\x03\x04....word/document.xml', 'latin1')), 'word');
  assert.equal(realFileType(Buffer.from('PK\x03\x04....xl/workbook.xml', 'latin1')), null);
  assert.equal(realFileType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), null);

  assert.deepEqual(inspectFile('pdf', pdfOf(3)), { kind: 'pdf', opens: true, pages: 3 });
  assert.equal(inspectFile('pdf', Buffer.from([0xff, 0xd8, 0xff, 0xe0])).opens, false, 'a photo called cv.pdf');
  assert.equal(inspectFile('word', pdfOf(1)).opens, true, 'a PDF called cv.doc is read');
  assert.equal(inspectFile('pdf', null).opens, true, 'not downloaded: go by the name');
  assert.equal(inspectFile('image', null).opens, false);

  assert.equal(pdfPageCount(pdfOf(1)), 1);
  // New PDFs keep the page list in a compressed stream.
  const packed = zlib.deflateSync(Buffer.from('1 0 2 40 <</Type /Pages /Count 2 /Kids [3 0 R 4 0 R]>> <</Type /Page>> <</Type /Page>>'));
  const modern = Buffer.concat([Buffer.from(`%PDF-1.5\n5 0 obj <</Type /ObjStm /N 3 /Length ${packed.length} /Filter /FlateDecode>>\nstream\n`, 'latin1'), packed, Buffer.from('\nendstream endobj', 'latin1')]);
  assert.equal(pdfPageCount(modern), 2);
  // Edited and saved again: the old page is still in the file.
  assert.equal(pdfPageCount(Buffer.concat([pdfOf(1), pdfOf(1)])), 1);
  assert.equal(pdfPageCount(Buffer.from('%PDF-1.7 encrypted')), null);
});

const gateInput = (files: GateFile[], extra: Partial<GateInput> = {}): GateInput => ({
  files, fileNames: [], customerSaid: '', texts: [], earlierFile: false, outbound: [], documentsOnFile: [], contactType: null, staffSpokeLast: false,
  language: 'roman_urdu', introduced: true, countryKnown: true, ...extra,
});
const PDF1: GateFile = { kind: 'pdf', opens: true, pages: 1 };
const PDF3: GateFile = { kind: 'pdf', opens: true, pages: 3 };
const WORD: GateFile = { kind: 'word', opens: true, pages: null };
const PHOTO: GateFile = { kind: 'image', opens: false, pages: null };
const VOICE: GateFile = { kind: 'audio', opens: false, pages: null };

test('file gate: every path of the flow', () => {
  const t = (files: GateFile[], extra: Partial<GateInput> = {}) => runFileGate(gateInput(files, extra))?.template ?? null;
  assert.equal(t([]), null, 'text only');
  assert.equal(t([PHOTO]), 'T_REJECT_IMAGE');
  assert.equal(t([VOICE]), 'T_VOICE_NOTE');
  assert.equal(t([{ kind: 'other', opens: false, pages: null }]), 'T_REJECT_FORMAT');
  assert.equal(t([{ kind: 'pdf', opens: false, pages: null }]), 'T_REJECT_FORMAT');
  assert.equal(t([PDF1]), 'T_CHECK_PASSPORT');
  assert.equal(t([WORD]), 'T_CHECK_PASSPORT', 'Word is accepted; its pages are unknown');
  assert.equal(t([PDF3]), 'T_FILE_RECEIVED');
  assert.equal(t([{ ...WORD, pages: 2 }]), 'T_FILE_RECEIVED');
  assert.equal(t([PDF1], { earlierFile: true }), 'T_COMBINE_ONE_FILE');
  assert.equal(t([PDF1, PDF1]), 'T_COMBINE_ONE_FILE');
  // The combined file they were asked for must be accepted, and nobody is asked to combine twice.
  assert.equal(t([PDF3], { earlierFile: true }), 'T_FILE_RECEIVED');
  for (const lang of ['roman_urdu', 'english', 'urdu'] as const) {
    assert.equal(t([PDF1], { earlierFile: true, outbound: [`Main Ayesha. ${gateText('T_COMBINE_ONE_FILE', lang)}`] }), 'T_DOCUMENT_RECEIVED', lang);
  }
  // Documents on file.
  assert.equal(t([PDF1], { documentsOnFile: ['CV'] }), 'T_DOCUMENT_RECEIVED', 'probably the passport');
  assert.equal(t([PDF1], { documentsOnFile: ['CV', 'Passport'], earlierFile: true }), 'T_DOCUMENT_RECEIVED', 'a medical report');
  assert.ok(!/\bCV\b/.test(runFileGate(gateInput([PHOTO], { documentsOnFile: ['CV'] }))!.reply), 'never asks for a CV that is on file');
  // Told to send this one document as a PDF: then it is right when it comes.
  const single = runFileGate(gateInput([PHOTO], { documentsOnFile: ['CV'] }))!.answer;
  assert.equal(t([PDF1], { documentsOnFile: ['CV'], earlierFile: true, outbound: [single] }), 'T_DOCUMENT_RECEIVED');
  // We, or staff, asked for a photo.
  assert.equal(t([PHOTO], { outbound: ['Apne passport ke pehle page ki saaf photo bhej dein.'] }), 'T_DOCUMENT_RECEIVED');
  assert.equal(t([PHOTO], { outbound: [gateText('T_REJECT_IMAGE', 'roman_urdu')] }), 'T_REJECT_IMAGE');
  // Not for people who are not looking for a job, nor while staff are talking to the customer.
  for (const type of ['employer', 'agency', 'partner', 'other', 'staff']) assert.equal(t([PHOTO], { contactType: type }), null, type);
  for (const type of [null, 'unknown', 'job_seeker', 'candidate']) assert.equal(t([PHOTO], { contactType: type }), 'T_REJECT_IMAGE', String(type));
  assert.equal(t([PHOTO], { staffSpokeLast: true }), null);

  const first = runFileGate(gateInput([PDF3], { introduced: false, countryKnown: false }))!;
  assert.ok(/^Main Ayesha, Falisha Manpower Enterprises se\. Shukriya/.test(first.reply) && /kis mulk/.test(first.reply) && !first.staffShouldLook);
  assert.ok(runFileGate(gateInput([PHOTO]))!.staffShouldLook, 'a photo may be a receipt or proof: staff still see it');
});

test('file gate: whoever sends a CV gets the channel link once', () => {
  const r = (files: GateFile[], extra: Partial<GateInput> = {}) => runFileGate(gateInput(files, extra))!.reply;
  const has = (reply: string) => reply.includes(VACANCY_CHANNEL_URL);
  const link = `Vacancies: ${VACANCY_CHANNEL_URL}`;
  assert.ok(has(r([PDF1])) && has(r([PDF3])) && has(r([WORD], { language: 'urdu' })) && has(r([PDF1, PDF1])));
  assert.ok(!has(r([PDF3], { outbound: [link] })), 'sent before');
  assert.ok(!has(r([PHOTO])) && !has(r([VOICE])));
  for (const name of ['Demand Letter.docx', 'Job_Order_Qatar.pdf', 'ABC company requirement.pdf']) assert.equal(runFileGate(gateInput([PDF3], { fileNames: [name] })), null, name);
  for (const name of ['Imran CV.docx', 'cv and passport.pdf', 'WhatsApp document.pdf', 'Driving License.pdf']) assert.ok(has(r([PDF3], { fileNames: [name] })), name);
  assert.ok(!has(r([PDF3], { customerSaid: 'meri umar 65 saal hai, Qatar' })), 'outside the age limit');
  // With words: whatever the AI leaves out is added.
  const answer = runFileGate(gateInput([PDF3], { texts: ['fees kitni hai?'] }))!.answer;
  assert.equal(completeFileAnswer('Fees ke liye 051-4927145-6.', answer, 'roman_urdu'), `Fees ke liye 051-4927145-6.\n${answer}`);
  assert.ok(has(completeFileAnswer('Aapki file mil gayi hai. Fees ke liye 051-4927145-6.', answer, 'roman_urdu')));
  assert.equal(completeFileAnswer(answer, answer, 'roman_urdu'), answer);
  // The same file answer within minutes is still recognised as a repeat.
  assert.ok(r([PDF1]).includes(runFileGate(gateInput([PDF1], { outbound: [link] }))!.answer));
});

test('file gate: words sent with the file are answered, not ignored', () => {
  for (const t of ['ye meri cv hai', 'passport', 'Please find my CV attached', 'Salam', 'یہ میری سی وی ہے', '']) assert.ok(onlyAboutTheFile([t]), t);
  for (const t of ['fees kitni hai?', 'cv for driver job in Qatar', 'company ne 3 mahine se salary nahi di', 'ye cv theek hai?', 'mera visa kab aayega', 'koi job hai']) assert.ok(!onlyAboutTheFile([t]), t);
  assert.equal(runFileGate(gateInput([PHOTO], { texts: ['fees kitni hai?'] }))!.sendAsIs, false);
  // A photo may be proof of a problem; a readable file is always confirmed.
  for (const t of ['company ne 4 mahine se salary nahi di, ye saboot hai', 'ye mera visa hai check kar dein', 'یہ رسید ہے']) {
    assert.equal(runFileGate(gateInput([PHOTO], { texts: [t] })), null, t);
    assert.equal(runFileGate(gateInput([PDF3], { texts: [t] }))?.template, 'T_FILE_RECEIVED', t);
  }
  assert.equal(runFileGate(gateInput([PHOTO], { texts: ['ye meri cv hai, visa kab lagega'] }))?.template, 'T_REJECT_IMAGE');
  const again = output({ reply: `Shukriya ji. ${gateText('T_ASK_FILE', 'roman_urdu')}`, contact_type: 'job_seeker' });
  assert.ok(checkDraft(draftInput(again, { burstText: 'Muhammad Asif, Gujranwala', oneFileRule: true, fileAsked: true })).fired.includes('reasked_file'));
  assert.ok(!checkDraft(draftInput(again, { burstText: 'Qatar', oneFileRule: true })).fired.includes('reasked_file'));
  assert.ok(asksForCvFile(gateText('T_ASK_FILE', 'roman_urdu')) && asksForCvFile(gateText('T_ASK_FILE', 'urdu')) && asksForCvFile(gateText('T_ASK_FILE', 'english')));
  assert.ok(!asksForCvFile('Shukriya ji. Aap kis mulk mein job chahte hain?'));
});

test('output filter: no photo and no typed CV instead of the file', () => {
  for (const bad of [
    'Ji, CV ki photo bhi bhej dein.', 'A clear photo also works.', 'Please send a clear photo of your passport.', 'Photo chalegi ji.',
    'Aap apni details yahan likh dein.', 'You can type your details here.', 'CV na ho to bhi registration ho sakti hai.', 'You can register without a CV.',
    'اپنے پاسپورٹ کی صاف تصویر بھیج دیں۔', 'براہ کرم اپنی معلومات یہاں لکھ دیں۔',
  ]) assert.ok(acceptsWithoutFile(bad), bad);
  for (const fine of [
    'Apni CV aur passport ek hi PDF ya Word file mein bhej dein.', 'Photo se CV nahi parhi ja sakti.', 'Please send a PDF, not a photo.',
    'Shukriya, aapki bheji hui photo mil gayi hai.', 'Please apna sawal type kar dein.', 'Aapki details note kar li hain.', 'تصویر سے سی وی نہیں پڑھی جا سکتی۔',
    'Koi aur baat hai to yahan likh dein.',
  ]) assert.ok(!acceptsWithoutFile(fine), fine);
  for (const lang of ['roman_urdu', 'english', 'urdu'] as const) {
    for (const t of ['T_REJECT_IMAGE', 'T_REJECT_FORMAT', 'T_COMBINE_ONE_FILE', 'T_CHECK_PASSPORT', 'T_FILE_RECEIVED', 'T_DOCUMENT_RECEIVED', 'T_ASK_FILE'] as const) {
      assert.ok(!acceptsWithoutFile(gateText(t, lang)), `${t} ${lang}`);
      assert.equal(detectLanguage(gateText(t, lang)), lang, `${t} ${lang}`);
    }
  }
  const reply = output({ reply: 'Ji, passport ki clear photo bhej dein.', contact_type: 'job_seeker', intent: 'cv_or_documents' });
  assert.ok(checkDraft(draftInput(reply, { burstText: 'ok', oneFileRule: true })).fired.includes('accepts_without_file'));
  assert.ok(!checkDraft(draftInput(reply, { burstText: 'ok' })).fired.includes('accepts_without_file'), 'staff asked for it');
});

test('what staff told the customer is not forgotten', () => {
  const staff = 'Asif sahib, aapka trade test 12 December ko Rawalpindi office mein hai, subah 9 baje aayein';
  const history = [
    { role: 'user' as const, content: 'test kab hai?' },
    { role: 'assistant' as const, content: `[staff message] ${staff}` },
    { role: 'user' as const, content: 'ok' },
    { role: 'assistant' as const, content: 'Ji, shukriya.' },
  ];
  assert.deepEqual(staffToldIn(history), [staff]);
  assert.deepEqual(staffToldIn(history.slice(2)), []);

  for (const said of ['Trade test ki jagah ki maloomat mere paas abhi nahi hai.', 'Test ki location mere paas maujood maloomat mein nahi hai.', "I don't have the location of your test right now.", 'میرے پاس ابھی یہ معلومات نہیں ہیں۔']) assert.ok(SAYS_NO_INFO_RE.test(said), said);
  for (const fine of ['Aapka test Rawalpindi office mein hai.', 'Photo se CV nahi parhi ja sakti.', 'Your test is at the Rawalpindi office at 9am.', "If you don't have a CV, a composing shop can make one."]) assert.ok(!SAYS_NO_INFO_RE.test(fine), fine);

  const miss = output({ reply: 'Test ki jagah ki maloomat mere paas abhi nahi hai.', contact_type: 'candidate', intent: 'application_status' });
  const r = checkDraft(draftInput(miss, { burstText: 'test kahan hai?', staffTold: [staff] }));
  assert.ok(r.fired.includes('no_info_but_staff_wrote') && r.regenerate.some((x) => x.includes('Rawalpindi')));
  assert.ok(!checkDraft(draftInput(miss, { burstText: 'test kahan hai?', staffTold: [] })).fired.includes('no_info_but_staff_wrote'));
});

test('unpaid salary or a kept passport always alerts staff', () => {
  for (const t of [
    'main qatar mein hoon 2 mahine se salary nahi mili company wale tang kar rahe hain',
    'company ne 4 mahine se salary nahi di',
    'My company has not paid my salary for 3 months',
    'The company has taken my passport',
    'kafeel ne passport rakh liya hai',
    'میں سعودی عرب میں ہوں، کمپنی نے تین مہینے سے تنخواہ نہیں دی',
  ]) assert.ok(workerInTrouble(t, t), t);
  for (const t of ['salary kitni milegi qatar mein?', 'salary nahi batayi aap ne', 'mera passport ban gaya hai', 'Is the salary paid monthly?', 'passport nahi hai mere paas']) assert.ok(!workerInTrouble(t, t), t);
});

test('asking for our OEP number does not make the customer an agency', () => {
  for (const said of ['aapka OEP number kya hai?', 'What is your OEP licence number?']) assert.notEqual(contactTypeSignal(said)?.type, 'agency', said);
  assert.equal(contactTypeSignal('OEP licence 2345/LHR, we are a recruitment agency')?.type, 'agency');
});

test('a curly apostrophe does not hide "I don\u2019t have a job"', () => {
  const r = checkDraft(draftInput(output({ reply: 'I don\u2019t have a suitable listing to share right now.', contact_type: 'job_seeker', intent: 'job_search' }), { burstText: 'ok' }));
  assert.ok(r.fired.includes('said_no_job') && r.regenerate.length);
});

test('age: found in the customer\'s words, never confused with experience', () => {
  const ages: Array<[string, number | null]> = [
    ['I am 51 years old', 51], ["I'm 17, can I apply?", 17], ['my age is 18', 18], ['age 50', 50], ['60 years old driver', 60],
    ['meri umar 51 saal hai', 51], ['umr 22 hai', 22], ['51 saal ka hoon', 51], ['main 21 saal ki hoon', 21], ['17 saal umar hai', 17],
    ['میری عمر 51 سال ہے', 51], ['میری عمر ۶۱ سال ہے', 61], ['میں 17 سال کا ہوں', 17],
    ['5 saal ka experience hai', null], ['electrician 15 saal ka tajurba', null], ['I am 10 years experienced', null], ['I have 20 years of experience', null],
    ['main 12 saal se driver hoon', null], ['need 25 drivers', null], ['job chahiye', null],
    ['meri umar 35 saal hai, 12 saal ka experience', 35],
  ];
  for (const [said, age] of ages) assert.equal(ageStated(said), age, said);
});

test('age: limits included, Saudi Arabia has its own', () => {
  const kind = (age: number, ...countries: string[]) => ageAdvice(age, countries).kind;
  for (const [age, want] of [[17, 'outside'], [18, 'inside'], [50, 'inside'], [51, 'outside']] as const) assert.equal(kind(age, 'UAE'), want, `UAE ${age}`);
  for (const [age, want] of [[21, 'outside'], [22, 'inside'], [60, 'inside'], [61, 'outside']] as const) assert.equal(kind(age, 'Saudi Arabia'), want, `Saudi ${age}`);
  // No country given: 18-21 and 51-60 depend on the country.
  for (const [age, want] of [[17, 'outside'], [18, 'depends'], [21, 'depends'], [22, 'inside'], [50, 'inside'], [51, 'depends'], [60, 'depends'], [61, 'outside']] as const) assert.equal(kind(age), want, `no country ${age}`);
  assert.equal(kind(55, 'Saudi Arabia', 'UAE'), 'depends');
  assert.equal(ageAdviceForTurn('Saudi', 'meri umar 20 saal hai\nSaudi')?.kind, 'outside', 'the country came in a later message');
  assert.equal(ageAdviceForTurn('welder hoon', 'meri umar 20 saal hai\nwelder hoon'), null, 'said once, not repeated');
  assert.equal(ageAdviceForTurn('Dubai', 'umar 55 saal, Saudi\nDubai')?.limits.join(), 'other', 'the country asked about now');
});

test('age: the limit must be stated when outside; the age is never asked', () => {
  const age = ageAdvice(51, ['UAE']);
  const left = checkDraft(draftInput(output({ reply: 'Ji, apni CV bhej dein.' }), { burstText: 'umar 51 saal, dubai', age }));
  assert.equal(left.missing, 'age_limit');
  for (const lang of ['roman_urdu', 'english', 'urdu'] as const) {
    const said = checkDraft(draftInput(output({ reply: ageLimitText(age.limits, lang) }), { targetLanguage: lang, burstText: '51', age }));
    assert.equal(said.missing, null, lang);
    assert.deepEqual(said.regenerate, [], lang);
  }
  assert.equal(checkDraft(draftInput(output({ reply: 'Ji, apni CV bhej dein.' }), { age: ageAdvice(50, ['UAE']) })).missing, null);
  for (const q of ['Aapki umar kya hai?', 'How old are you?', 'Please share your age.', 'آپ کی عمر کتنی ہے؟', 'Apni umar bata dein.']) {
    assert.ok(ASKS_AGE_RE.test(q), q);
    assert.ok(checkDraft(draftInput(output({ reply: q }))).fired.includes('asked_age'), q);
  }
  for (const fine of ['Visa ke liye umar ki had 18 se 50 saal hai.', 'The visa age limit for Saudi Arabia is 22 to 60 years.', 'ویزا کے لیے عمر کی حد 18 سے 50 سال ہے۔', 'What is your trade?']) assert.ok(!ASKS_AGE_RE.test(fine), fine);
});

test('fixed routing lines pass our own checks in every language', () => {
  const routes = ['fees', 'office_info', 'employer', 'saudi_services', 'cv_whatsapp', 'cv_email', 'general', 'website', 'address', 'hours', 'vacancies', 'visit_visa', 'outside_visa'] as const;
  for (const route of routes) {
    for (const lang of ['roman_urdu', 'english', 'urdu'] as const) {
      const text = routeAnswer(route, lang);
      const r = checkDraft(draftInput(output({ reply: text, contact_type: route === 'employer' ? 'employer' : 'unknown' }), { targetLanguage: lang }));
      assert.deepEqual(r.regenerate, [], `${route}/${lang}: ${r.fired.join(', ')}`);
      assert.equal(r.reply, text, `${route}/${lang} is sent as written`);
    }
  }
  const closed = handoffNoticeText('fees', 'english', { open: false, next: 'monday' });
  assert.ok(closed.includes(OFFICE_LANDLINE) && /opens on Monday at 9am/.test(closed) && !/will reply/.test(closed));
  assert.ok(handoffNoticeText('employer_commercial', 'roman_urdu', { open: true, next: null }).includes(EMPLOYER_PHONE));
});

// ── Report ───────────────────────────────────────────────────────────────────

const failed = results.filter((r) => r.error);
console.log('WhatsApp assistant checks (offline)');
console.log(`Tests: ${results.length}  Passed: ${results.length - failed.length}  Failed: ${failed.length}`);
for (const f of failed) console.log(`- ${f.name}\n  ${f.error}`);
if (failed.length) process.exitCode = 1;
else console.log('All assistant checks passed.');
