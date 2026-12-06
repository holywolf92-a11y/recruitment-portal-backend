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
import { alreadySentIn, buildContextBlock, messageForModel, routeModule, type ContactCard } from '../services/whatsappAssistant/assistantEngine';
import { cardFromRecords } from '../services/whatsappAssistant/assistantTurn';
import { assistantMode } from '../services/whatsappAssistant/assistantMode';
import { actionHelpers } from '../services/whatsappAssistant/assistantActions';
import { handoffNoticeText, officeOpensNote, passedOnNoticeText } from '../services/whatsappAssistant/messages';
import { BUILT_IN_FACTS, factsForMode, factsText } from '../services/whatsappAssistant/knowledge';
import { contactTypeSignal } from '../services/whatsappAssistant/contactType';
import { countriesMentioned, experienceMentioned, toldInChat, toldInChatLine } from '../services/whatsappAssistant/toldInChat';
import { detectLanguage, pickReplyLanguage } from '../services/whatsappAssistant/language';
import type { AssistantOutput } from '../services/whatsappAssistant/replySchema';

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
  const ok = stripDisallowedLinksAndNumbers('Raja Abid: +92 330 333 3335', FACTS);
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
  assert.match(block, /\[EMPLOYER CONTACT\] Employers: Raja Abid/);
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
  ]) assert.ok(NO_JOB_RE.test(said), said);
  for (const fine of [
    "Noted: bike rider (5 years) and telemarketing (3 years), Russia. We'll update you when a suitable job comes up. Please send your CV here.",
    'No job is guaranteed, but your profile is saved.',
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

// ── Report ───────────────────────────────────────────────────────────────────

const failed = results.filter((r) => r.error);
console.log('WhatsApp assistant checks (offline)');
console.log(`Tests: ${results.length}  Passed: ${results.length - failed.length}  Failed: ${failed.length}`);
for (const f of failed) console.log(`- ${f.name}\n  ${f.error}`);
if (failed.length) process.exitCode = 1;
else console.log('All assistant checks passed.');
