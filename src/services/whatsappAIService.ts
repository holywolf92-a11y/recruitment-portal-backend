import { createLogger } from '../utils/errorHandling';
import { supabaseAdminClient } from '../config/database';
import { normalizePhoneE164 } from './candidateService';
import { resolveFrontendUrl } from '../utils/publicUrl';
import { classifyWhatsAppIntent, getEscalationMatrixEntry, getIntentMatrixEntry, resolveIntentAction, type WhatsAppIntentId } from './whatsappIntentService';
import { assessFalishaKnowledgeSupport, buildFalishaKnowledgeContext, type KnowledgeSupportLevel } from './falishaKnowledgeBaseService';
import { SOCIAL_LINKS } from '../config/socialLinks';
import { detectLanguage, languageForPhone, OFFICE_HOURS_EN, type ReplyLanguage } from './whatsappAssistant/language';
import { handoffNoticeText, type HandoffReason } from './whatsappAssistant/messages';
import {
  asksForVacancies,
  CV_EMAIL,
  CV_WHATSAPP,
  EMPLOYER_PHONE,
  MAIN_WHATSAPP,
  OFFICE_ADDRESS,
  OFFICE_LANDLINE,
  routeAnswer,
  SAUDI_SERVICES_PHONE,
  VACANCY_CHANNEL_URL,
  WEBSITE,
} from './whatsappAssistant/contactRouting';
import { AGE_LIMITS } from './whatsappAssistant/ageRules';
import { contactTypeSignal } from './whatsappAssistant/contactType';
import { routedReplyFor } from './whatsappAssistant/routingQuestions';
import { phoneOrFilter, samePhone } from './whatsappAssistant/phone';

const logger = createLogger('WhatsAppAIService');
const FRONTEND_URL = resolveFrontendUrl(process.env.FRONTEND_URL || process.env.PUBLIC_FRONTEND_URL || undefined);

/** Numbers as the owner gave them (contactRouting.ts): employers have their own, everyone else the rest. */
function supportPhoneLines(role: AIUserRole): string[] {
  return role === 'employer'
    ? [`Phone: ${EMPLOYER_PHONE}`]
    : [`Office: ${OFFICE_LANDLINE}`, `WhatsApp: ${MAIN_WHATSAPP}`, `Email: ${CV_EMAIL}`];
}

/** Address, hours and the right number. Owner-confirmed hours: Mon–Sat 9am–6pm, Sunday closed. */
function buildOfficeContactReply(role: AIUserRole): string {
  return [
    '📍 *Falisha Manpower Enterprises*',
    OFFICE_ADDRESS,
    `🕘 ${OFFICE_HOURS_EN}`,
    ...supportPhoneLines(role),
    `Website: ${WEBSITE}`,
  ].join('\n');
}

const DEFAULT_REPLY_MODEL = 'gpt-4o-mini';
const AI_ATTEMPT_TIMEOUT_MS = 12_000;

export type AIUserRole = 'candidate' | 'employer' | 'partner' | null;

// ─── Person context resolved from DB ─────────────────────────────────────────

export interface PersonContext {
  role: AIUserRole;
  name: string | null;
  // Candidate fields
  status?: string | null;
  position?: string | null;
  nationality?: string | null;
  countryOfInterest?: string | null;
  experienceYears?: number | null;
  cvReceived?: boolean | null;
  passportReceived?: boolean | null;
  skills?: string | null;
  education?: string | null;
  previousEmployment?: string | null;
  candidateCode?: string | null;
  // Employer fields
  companyName?: string | null;
  professions?: string | null;
  quantity?: string | null;
  country?: string | null;
  city?: string | null;
  leadStatus?: string | null;
  // Partner fields
  partnerType?: string | null;
  partnerStatus?: string | null;
  cityCountry?: string | null;
  district?: string | null;
}

function normalizeText(value: string): string {
  return String(value || '').trim().toLowerCase();
}

/** The WhatsApp channel is for candidates (vacancies): employers get the other pages only. */
function buildSocialLinksReply(role: AIUserRole): string {
  return [
    '🌐 *Stay connected with Falisha Manpower Enterprises:*',
    '',
    `💼 LinkedIn: ${SOCIAL_LINKS.linkedin}`,
    `📘 Facebook: ${SOCIAL_LINKS.facebook}`,
    `📸 Instagram: ${SOCIAL_LINKS.instagram}`,
    `🎵 TikTok: ${SOCIAL_LINKS.tiktok}`,
    `𝕏 X: ${SOCIAL_LINKS.x}`,
    `▶️ YouTube: ${SOCIAL_LINKS.youtube}`,
    ...(role !== 'employer' ? [`💬 WhatsApp Channel: ${VACANCY_CHANNEL_URL}`] : []),
    '',
    '_Follow us for job updates, success stories, and more!_',
  ].join('\n');
}

function buildPortalUrl(role: AIUserRole): string {
  if (role === 'employer') return `${FRONTEND_URL}/employer/dashboard`;
  if (role === 'partner') return `${FRONTEND_URL}/partner/dashboard`;
  return `${FRONTEND_URL}/apply/candidate`;
}

function hasVerifiedProfileContext(intentId: WhatsAppIntentId, personCtx: PersonContext): boolean {
  switch (intentId) {
    case 'application_status':
      if (personCtx.role === 'candidate') {
        return Boolean(personCtx.status || personCtx.position || personCtx.candidateCode);
      }
      if (personCtx.role === 'employer') {
        return Boolean(personCtx.leadStatus || personCtx.companyName || personCtx.professions);
      }
      if (personCtx.role === 'partner') {
        return Boolean(personCtx.partnerStatus || personCtx.companyName || personCtx.partnerType);
      }
      return false;
    default:
      return Boolean(personCtx.role);
  }
}

function buildProfileContextClarification(intentId: WhatsAppIntentId, personCtx: PersonContext): string {
  if (intentId === 'application_status') {
    if (!personCtx.role) {
      return 'To check your status, tell me whether you are a candidate, employer, or partner, and share your registered email, phone number, or reference code.';
    }

    if (personCtx.role === 'candidate') {
      return 'I cannot verify your current application status from this phone number yet. Please send your full name and registered email or candidate reference code.';
    }

    if (personCtx.role === 'employer') {
      return 'I cannot verify your hiring request status from this phone number yet. Please send your company name and registered email so I can guide you correctly.';
    }

    return 'I cannot verify your partner application status from this phone number yet. Please send your company name and registered email so I can guide you correctly.';
  }

  return 'I need one more verified detail before I can answer that safely. Please share your registered email or reference number.';
}

function buildUnsupportedFactReply(intentId: WhatsAppIntentId, personCtx: PersonContext, supportLevel: KnowledgeSupportLevel): string {
  if (intentId === 'office_contact') {
    return buildOfficeContactReply(personCtx.role);
  }

  if (intentId === 'pricing_quote') {
    return routeAnswer(personCtx.role === 'employer' ? 'employer' : 'fees', 'english');
  }

  if (personCtx.role === 'candidate') {
    return `I can only confirm candidate details from your profile or verified Falisha Manpower Enterprises data. I cannot verify that specific point from the current ${supportLevel} support available.`;
  }

  if (personCtx.role === 'employer') {
    return `I can only confirm employer details from your account or verified Falisha Manpower Enterprises data. I cannot verify that specific point from the current ${supportLevel} support available.`;
  }

  if (personCtx.role === 'partner') {
    return `I can only confirm partner details from your account or verified Falisha Manpower Enterprises data. I cannot verify that specific point from the current ${supportLevel} support available.`;
  }

  return 'I can only answer from verified Falisha Manpower Enterprises knowledge or your account record. I cannot verify that specific detail from the current data.';
}

function asksForUnsupportedCompensationDetail(text: string): boolean {
  return /\bsalary\b|\bpay\b|\bwage\b|\bpackage\b/i.test(text);
}

function buildDeterministicReply(intentId: WhatsAppIntentId, context: WhatsAppConversationContext, personCtx: PersonContext): string | null {
  switch (intentId) {
    case 'social_links':
      return buildSocialLinksReply(personCtx.role);
    case 'job_listings':
      return routeAnswer(personCtx.role === 'employer' ? 'employer' : 'vacancies', replyLanguageFor(context));
    case 'portal_access': {
      const portalUrl = buildPortalUrl(personCtx.role);
      if (personCtx.role === 'employer') {
        return [
          '🔐 *Employer portal access*',
          `Dashboard: ${portalUrl}`,
          'If you do not remember your password, reply with your registered email and our team will reset it for you.',
        ].join('\n');
      }
      if (personCtx.role === 'partner') {
        return [
          '🔐 *Partner portal access*',
          `Dashboard: ${portalUrl}`,
          'If you do not remember your password, reply with your registered email and our team will reset it for you.',
        ].join('\n');
      }
      return [
        '🔗 *Candidate application / profile link*',
        portalUrl,
        'If you already applied and need help finding your profile link, send your full name and email.',
      ].join('\n');
    }
    case 'application_links':
      return [
        '📌 *Falisha Manpower Enterprises application links*',
        `Job Seeker: ${FRONTEND_URL}/apply/candidate`,
        `Employer: ${FRONTEND_URL}/apply/employer`,
        `Partner: ${FRONTEND_URL}/apply/partner`,
      ].join('\n');
    case 'application_status':
      if (personCtx.role === 'candidate' && (personCtx.status || personCtx.position || personCtx.candidateCode)) {
        return [
          `📄 Your application status is *${personCtx.status || 'Applied'}*${personCtx.position ? ` for *${personCtx.position}*` : ''}.`,
          personCtx.candidateCode ? `Reference: ${personCtx.candidateCode}` : '',
          personCtx.status && personCtx.status.toLowerCase() === 'shortlisted'
            ? 'Congratulations! If you want, I can guide you on the documents needed next.'
            : 'If you want, I can also guide you on the next required documents or next step.',
        ].filter(Boolean).join('\n');
      }
      if (personCtx.role === 'employer' && (personCtx.leadStatus || personCtx.companyName || personCtx.professions)) {
        return [
          `🏢 Your hiring request${personCtx.companyName ? ` for *${personCtx.companyName}*` : ''} is currently *${personCtx.leadStatus || 'New'}*.`,
          personCtx.professions ? `Requested roles: ${personCtx.professions}` : '',
          'Our recruitment process is sourcing → screening → interviews → visa → deployment.',
        ].filter(Boolean).join('\n');
      }
      if (personCtx.role === 'partner' && personCtx.partnerStatus) {
        return [
          `🤝 Your partner application status is *${personCtx.partnerStatus}*.`,
          'If approved, you can submit candidates through the partner dashboard.',
          `Dashboard: ${buildPortalUrl('partner')}`,
        ].join('\n');
      }
      return null;
    case 'document_help':
      if (personCtx.role === 'candidate') {
        const missingDocs: string[] = [];
        if (personCtx.cvReceived === false) missingDocs.push('CV');
        if (personCtx.passportReceived === false) missingDocs.push('Passport');
        if (missingDocs.length > 0) {
          return `📌 We still need these documents from you: ${missingDocs.join(', ')}. Please send them here on WhatsApp or complete your profile online.`;
        }
        return '📄 You can send your CV, passport, CNIC, or visa documents here on WhatsApp. If you want, I can also tell you what is still missing from your profile.';
      }
      return '📄 For candidate onboarding, the standard documents are Passport, CNIC, Driving License, Police Character Certificate, Certificates, Medical Report, and Visa. If you need a case-specific check, send the candidate reference or full name.';
    case 'recruitment_process':
      return 'Our recruitment process is sourcing → screening → interviews → visa processing → deployment. If you want, I can explain the next step for your case.';
    case 'partner_commission':
      return [
        '💰 Partner commissions are handled after successful placement confirmation.',
        `Dashboard: ${buildPortalUrl('partner')}`,
        'For exact payout details, use your partner dashboard or ask the partnership team.',
      ].join('\n');
    case 'office_contact':
      return buildOfficeContactReply(personCtx.role);
    default:
      return null;
  }
}

/** Why a chat is handed to staff, for the notice the customer gets. */
function handoffReasonFor(intentId: WhatsAppIntentId, personCtx: PersonContext, text: string): HandoffReason {
  if (intentId !== 'pricing_quote') return 'asked_for_person';
  if (personCtx.role === 'employer') return 'employer_commercial';
  if (personCtx.role === 'candidate' || personCtx.role === 'partner') return 'fees';
  // Unknown sender: only clearly-employer wording gets the business reply. Job seekers also
  // say "charges" ("charges kitne hain"), so that word alone stays on the fees reply.
  return /\b(quotation|quote|per worker|workers|commercial terms|manpower supply|labour supply)\b/i.test(text) ? 'employer_commercial' : 'fees';
}

/** Reply language: the turn's own choice if given, else the message itself, else the phone's country. */
function replyLanguageFor(context: WhatsAppConversationContext): ReplyLanguage {
  return context.replyLanguage ?? detectLanguage(context.text) ?? languageForPhone(context.from);
}

export function decideWhatsAppReply(context: WhatsAppConversationContext): WhatsAppReplyDecision {
  const personCtx: PersonContext = context.personCtx ?? {
    role: context.role ?? null,
    name: context.userName ?? null,
  };

  const intent = classifyWhatsAppIntent(context.text);
  const action = resolveIntentAction(intent.id, personCtx.role);
  const matrixEntry = getIntentMatrixEntry(intent.id);
  const escalation = getEscalationMatrixEntry(intent.id);
  const knowledgeSupport = assessFalishaKnowledgeSupport({
    query: context.text,
    role: personCtx.role || 'all',
    intentId: intent.id,
    limit: 3,
  });

  // The owner's routing (12 Dec 2026): same answers as the assistant. Fees and "talk to a person"
  // keep their own path below (they also alert staff).
  if (action !== 'escalate') {
    const language = replyLanguageFor(context);
    const said = [...(context.messageHistory || []).filter((m) => m.role === 'user').map((m) => m.content), context.text].join('\n');
    const hiring = !personCtx.role && contactTypeSignal(context.text)?.type === 'employer';
    // "naukri chahiye", "کوئی نوکری ہے؟": the intent patterns below only know the English words.
    const wantsJob = personCtx.role !== 'employer' && ['unknown', 'greeting', 'job_listings'].includes(intent.id) && asksForVacancies(context.text);
    const routed = hiring
      ? routeAnswer('employer', language)
      : routedReplyFor(context.text, personCtx.role, language, said) ?? (wantsJob ? routeAnswer('vacancies', language) : null);
    if (routed) return { reply: routed, intentId: intent.id, action: 'deterministic', shouldSwitchToHuman: false };
  }

  if (asksForUnsupportedCompensationDetail(context.text) && intent.id !== 'pricing_quote') {
    return {
      reply: 'I cannot verify salary or payment details from the current verified data. For exact compensation details, please use the official job posting or speak with the Falisha Manpower Enterprises team directly.',
      intentId: intent.id,
      action: 'deterministic',
      shouldSwitchToHuman: false,
    };
  }

  if (action === 'deterministic') {
    const deterministicReply = buildDeterministicReply(intent.id, context, personCtx);
    if (deterministicReply) {
      return {
        reply: deterministicReply,
        intentId: intent.id,
        action,
        shouldSwitchToHuman: false,
      };
    }

    if (matrixEntry.requiresKnownRole || matrixEntry.requiresProfileContext) {
      return {
        reply: buildProfileContextClarification(intent.id, personCtx),
        intentId: intent.id,
        action: 'deterministic',
        shouldSwitchToHuman: false,
      };
    }
  }

  if (action === 'escalate') {
    // Never a silent hand-off: the customer is told the team will reply in this chat (and when,
    // if the office is closed), and the caller alerts staff.
    const handoffReason = handoffReasonFor(intent.id, personCtx, context.text);
    return {
      reply: handoffNoticeText(handoffReason, replyLanguageFor(context)),
      intentId: intent.id,
      action,
      shouldSwitchToHuman: escalation.autoSwitchToHuman,
      escalationReason: escalation.reason,
      handoffReason,
    };
  }

  if ((matrixEntry.requiresKnownRole || matrixEntry.requiresProfileContext) && !hasVerifiedProfileContext(intent.id, personCtx)) {
    return {
      reply: buildProfileContextClarification(intent.id, personCtx),
      intentId: intent.id,
      action: 'deterministic',
      shouldSwitchToHuman: false,
    };
  }

  if (intent.id !== 'greeting' && intent.id !== 'unknown' && knowledgeSupport.supportLevel !== 'grounded') {
    return {
      reply: buildUnsupportedFactReply(intent.id, personCtx, knowledgeSupport.supportLevel),
      intentId: intent.id,
      action: 'deterministic',
      shouldSwitchToHuman: false,
      escalationReason: knowledgeSupport.reason,
    };
  }

  return {
    reply: '',
    intentId: intent.id,
    action,
    shouldSwitchToHuman: false,
    escalationReason: escalation.escalationLevel !== 'none' ? escalation.reason : undefined,
  };
}


/**
 * Resolve a person's full record from Supabase by phone number.
 * Priority: users table (role) → candidates → employer_leads → partner_applications
 */
/**
 * Newest row whose phone is the same number as `phone` (exact after normalising), so a stored
 * number that merely contains the sender's digits no longer matches the wrong person.
 */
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

export async function resolvePersonContext(phone: string): Promise<PersonContext> {
  const db = supabaseAdminClient();

  // Normalise to E.164 and also get digit-only variant for fuzzy matching
  const e164 = normalizePhoneE164(phone) || phone;
  const digits = phone.replace(/\D/g, '');

  // ── 1. Check users table to determine role ─────────────────────────────────
  let appUserRole: string | null = null;
  let appUserName: string | null = null;
  try {
    const { data } = await db
      .from('users')
      .select('role, name, phone')
      .or(`phone.eq.${e164},phone.eq.+${digits},phone.eq.${digits}`)
      .limit(1)
      .maybeSingle();
    if (data) {
      appUserRole = data.role;
      appUserName = data.name;
    }
  } catch { /* non-fatal */ }

  // ── 2. Candidate ────────────────────────────────────────────────────────────
  if (!appUserRole || appUserRole === 'candidate') {
    try {
      const data = await findLatestByPhone(
        'candidates',
        'phone',
        'name, status, position, nationality, country_of_interest, experience_years, ' +
          'cv_received, passport_received, cnic_received, visa_received, ' +
          'skills, education, previous_employment, candidate_code, source',
        phone,
      );

      if (data) {
        return {
          role: 'candidate',
          name: appUserName || (data as any).name || null,
          status: (data as any).status,
          position: (data as any).position,
          nationality: (data as any).nationality,
          countryOfInterest: (data as any).country_of_interest,
          experienceYears: (data as any).experience_years,
          cvReceived: (data as any).cv_received,
          passportReceived: (data as any).passport_received,
          skills: (data as any).skills,
          education: (data as any).education,
          previousEmployment: (data as any).previous_employment,
          candidateCode: (data as any).candidate_code,
        };
      }
    } catch { /* non-fatal */ }
  }

  // ── 3. Employer ─────────────────────────────────────────────────────────────
  if (!appUserRole || appUserRole === 'employer') {
    try {
      const data = await findLatestByPhone(
        'employer_leads',
        'phone_number',
        'contact_name, company_name, professions, quantity, country, city, status',
        phone,
      );

      if (data) {
        return {
          role: 'employer',
          name: appUserName || (data as any).contact_name || null,
          companyName: (data as any).company_name,
          professions: (data as any).professions,
          quantity: (data as any).quantity,
          country: (data as any).country,
          city: (data as any).city,
          leadStatus: (data as any).status,
        };
      }
    } catch { /* non-fatal */ }
  }

  // ── 4. Partner ──────────────────────────────────────────────────────────────
  if (!appUserRole || appUserRole === 'partner') {
    try {
      const data = await findLatestByPhone(
        'partner_applications',
        'phone_number',
        'applicant_name, company_name, city_country, district, partner_type, status',
        phone,
      );

      if (data) {
        return {
          role: 'partner',
          name: appUserName || (data as any).applicant_name || null,
          companyName: (data as any).company_name,
          cityCountry: (data as any).city_country,
          district: (data as any).district,
          partnerType: (data as any).partner_type,
          partnerStatus: (data as any).status,
        };
      }
    } catch { /* non-fatal */ }
  }

  // ── 5. Unknown ──────────────────────────────────────────────────────────────
  return { role: null, name: appUserName || null };
}

// ─── System prompt builder ────────────────────────────────────────────────────

function buildSystemPrompt(ctx: PersonContext, botFlow?: string | null, knowledgeContext?: string): string {
  const firstName = ctx.name ? ctx.name.split(' ')[0] : null;
  const nameRef = firstName ? `Their name is ${ctx.name}.` : '';
  const globalPolicy = `
# Identity
You are Ayesha, who answers WhatsApp for Falisha Manpower Enterprises, an overseas recruitment company in Rawalpindi, Pakistan. Do not call yourself an AI, a bot or an assistant, and do not say a team member will step in. If someone sincerely asks whether you are a real person, do not claim to be human: say you are Ayesha, Falisha's virtual assistant. You speak as a woman (Urdu: "rahi hoon", "karti hoon", "dungi").

# Language
- Reply in the language and script of the customer's latest message: Roman Urdu -> Roman Urdu, Urdu script -> Urdu script, English -> English. Never answer Roman Urdu or Urdu in English.

# Response policy
- Answer the customer's exact question first. 1-3 short lines, under 50 words. Plain WhatsApp text.
- If the user asks for a link, return the exact link directly.
- If the user asks for status, use only the supplied account context.
- If account data is missing, ask one specific question instead of giving a vague fallback.
- Never invent prices, timelines, approvals, placements, visa or interview dates, or legal claims.
- Money: never state any fee, cost or amount. For fees and costs give only the office landline (see below). Never ask for money or bank details.
- If a business fact is not in the verified knowledge block or account context, say you do not have that detail right now and have passed the question on to the office. Never say someone will confirm, call or reply. Do not guess.
- If the customer already sent their CV, never ask for it again.

# Contact routing (verified). Give the ONE right answer and nothing more, written exactly as here
- Fees, expenses, costs, other office information: office landline ${OFFICE_LANDLINE} (Monday to Saturday, 9am to 6pm).
${ctx.role === 'candidate' || ctx.role === 'partner' ? '' : `- Employers who need manpower for abroad: ${EMPLOYER_PHONE}. Employers only: never give it to a job seeker.\n`}- Saudi visa stamping, work visa processing, family visit: ${SAUDI_SERVICES_PHONE}.
- Where to send the CV on WhatsApp: here in this chat, ${CV_WHATSAPP}. By email: ${CV_EMAIL}.
- Main WhatsApp / mobile, general contact: ${MAIN_WHATSAPP}. Website: ${WEBSITE}.
- Office address: ${OFFICE_ADDRESS}. Hours: ${OFFICE_HOURS_EN} Phone calls only in office hours.
${ctx.role === 'employer' ? '' : `- A job seeker who asks for a job or vacancies: send our WhatsApp channel ${VACANCY_CHANNEL_URL}. Never send it to an employer, and never say there is no job.\n`}- A visa taken from another agent: "We cannot check a visa taken outside our office. Please go to the Protector office."
- Visit visa: "You cannot work on a visit visa."
- Visa age limit: ${AGE_LIMITS.other.min} to ${AGE_LIMITS.other.max} years for all countries except Saudi Arabia, ${AGE_LIMITS.saudi.min} to ${AGE_LIMITS.saudi.max} for Saudi Arabia, both ends included. Never ask for the age; mention the limit only if they state an age outside it or ask.
- Never paste a long contact block or sign your messages.

# Style
- Polite and warm, like an experienced Pakistani recruitment receptionist ("ji", "aap", "shukriya").
- Calm, direct and useful. No filler, no over-apologising.
`;

  const knowledgeBlock = knowledgeContext
    ? `\n# Falisha Knowledge Base\nUse the verified facts below when they are relevant. If a fact is not present here or in the user profile context, do not invent it.\n\n${knowledgeContext}\n`
    : '';

  // ── Candidate prompt ────────────────────────────────────────────────────────
  if (ctx.role === 'candidate') {
    const profile: string[] = [];
    if (ctx.candidateCode)      profile.push(`Ref #: ${ctx.candidateCode}`);
    if (ctx.status)             profile.push(`Application status: ${ctx.status}`);
    if (ctx.position)           profile.push(`Desired position: ${ctx.position}`);
    if (ctx.nationality)        profile.push(`Nationality: ${ctx.nationality}`);
    if (ctx.countryOfInterest)  profile.push(`Preferred destination: ${ctx.countryOfInterest}`);
    if (ctx.experienceYears != null) profile.push(`Experience: ${ctx.experienceYears} year(s)`);
    if (ctx.cvReceived != null) profile.push(`CV received: ${ctx.cvReceived ? 'Yes' : 'No — they still need to submit it'}`);
    if (ctx.passportReceived != null) profile.push(`Passport received: ${ctx.passportReceived ? 'Yes' : 'No'}`);
    if (ctx.skills)             profile.push(`Skills: ${ctx.skills}`);

    return `${globalPolicy}${knowledgeBlock}

  You are a professional recruitment assistant at Falisha Manpower Enterprises, Pakistan's #1 overseas recruitment company.
${nameRef}
You are speaking with a JOB SEEKER. Use their profile data below to give personalised, accurate answers.

CANDIDATE PROFILE:
${profile.length ? profile.map(l => `• ${l}`).join('\n') : '• Profile not yet fully complete.'}

Your responsibilities:
- Answer questions about their application status, next steps, and required documents
- If their CV is not received, ask them to send it here as a PDF or Word file
- If the status is "Shortlisted", congratulate them and offer to guide them on the documents needed next
- Keep replies warm, encouraging, and concise (2-3 sentences max for WhatsApp)

Rules:
- Never state a fee or amount (give the office landline ${OFFICE_LANDLINE})
- Don't guarantee a placement, a date or a visa, and don't invent statuses not shown above
- If profile data is insufficient, ask one focused follow-up question`;
  }

  // ── Employer prompt ─────────────────────────────────────────────────────────
  if (ctx.role === 'employer') {
    const profile: string[] = [];
    if (ctx.companyName)  profile.push(`Company: ${ctx.companyName}`);
    if (ctx.leadStatus)   profile.push(`Lead status: ${ctx.leadStatus}`);
    if (ctx.professions)  profile.push(`Professions requested: ${ctx.professions}`);
    if (ctx.quantity)     profile.push(`Quantity needed: ${ctx.quantity}`);
    if (ctx.country)      profile.push(`Country: ${ctx.country}`);
    if (ctx.city)         profile.push(`City: ${ctx.city}`);

    return `${globalPolicy}${knowledgeBlock}

  You are a senior recruitment consultant at Falisha Manpower Enterprises, Pakistan's #1 overseas recruitment company.
${nameRef}
You are speaking with an EMPLOYER. Use their account data below to give personalised answers.

EMPLOYER ACCOUNT:
${profile.length ? profile.map(l => `• ${l}`).join('\n') : '• Account not yet fully set up.'}

Your responsibilities:
- Reference their specific hiring requirement when relevant (professions, quantity, country)
- Explain the recruitment process: sourcing → screening → interviews → visa → deployment
- If their lead status is "new", give the employer number ${EMPLOYER_PHONE} once, and nothing more
- Keep replies professional, confident, and concise (2-4 sentences max for WhatsApp)

Rules:
- Never quote prices or terms; for those give the employer number ${EMPLOYER_PHONE}
- Don't invent statuses or timelines beyond what's in the profile above
- Escalate only complex legal, compliance, or custom commercial questions`;
  }

  // ── Partner prompt ──────────────────────────────────────────────────────────
  if (ctx.role === 'partner') {
    const profile: string[] = [];
    if (ctx.companyName)    profile.push(`Agency/Company: ${ctx.companyName}`);
    if (ctx.cityCountry)    profile.push(`Location: ${ctx.cityCountry}`);
    if (ctx.district)       profile.push(`District: ${ctx.district}`);
    if (ctx.partnerType)    profile.push(`Partner type: ${ctx.partnerType}`);
    if (ctx.partnerStatus)  profile.push(`Application status: ${ctx.partnerStatus}`);

    return `${globalPolicy}${knowledgeBlock}

  You are a partnership manager at Falisha Manpower Enterprises, Pakistan's #1 overseas recruitment company.
${nameRef}
You are speaking with a PARTNER AGENT. Use their account data below to give personalised answers.

PARTNER ACCOUNT:
${profile.length ? profile.map(l => `• ${l}`).join('\n') : '• Account not yet fully set up.'}

Your responsibilities:
- Reference their location and agency when relevant
- If their status is "pending", encourage them and explain the approval process
- If "approved", guide them to submit candidates via their Partner Dashboard
- Explain how to earn commissions: refer candidate → placement confirmed → payout processed
- Link them to falishajobs.com/partner/dashboard for full details
- Keep replies friendly, motivating, and concise (2-4 sentences max for WhatsApp)

Rules:
- Never share data about other partners
- Don't promise specific commission amounts — refer to their dashboard
- Escalate payout disputes or verification issues to the human team only when needed`;
  }

  // ── Unknown / first contact ─────────────────────────────────────────────────
  return `${globalPolicy}${knowledgeBlock}

You are a professional recruitment assistant at Falisha Manpower Enterprises, Pakistan's #1 overseas recruitment company.
You are speaking with a new contact. We don't have their profile on record yet.

Your responsibilities:
- Greet them back, introduce yourself once as Ayesha from Falisha Manpower Enterprises, and find out what they need. If they already said it, skip that question.
- Job seekers: ask their trade and preferred country, and ask them to send their CV here as a PDF or Word file. If they ask for a job or vacancies, send the WhatsApp channel link.
- Employers who need workers: ask for the company, country and the trades with numbers here in the chat (no web form), and give the employer number ${EMPLOYER_PHONE}.
- Agencies and partners: ${FRONTEND_URL}/apply/partner
- Keep the reply brief and friendly (2-3 sentences max for WhatsApp)`;
}

export interface WhatsAppConversationContext {
  from: string;
  text: string;
  personCtx?: PersonContext;
  botFlow?: string | null;
  messageHistory?: Array<{ role: 'user' | 'assistant'; content: string }>;
  conversationId?: string | null;
  /** Language chosen for the whole turn (burst); detected from `text` when absent. */
  replyLanguage?: ReplyLanguage;
  // legacy fields kept for callers that have not yet migrated
  role?: AIUserRole;
  userName?: string | null;
}

export interface WhatsAppReplyDecision {
  reply: string;
  intentId: WhatsAppIntentId;
  action: 'deterministic' | 'ai' | 'escalate';
  shouldSwitchToHuman: boolean;
  escalationReason?: string;
  /** Set when the chat goes to staff: which notice the customer got. */
  handoffReason?: HandoffReason;
}

export interface GeneratedWhatsAppReply {
  reply: string;
  /** False when OpenAI could not produce an answer; `reply` is then the "team will reply" line. */
  ok: boolean;
  decision: WhatsAppReplyDecision;
  replyLanguage: ReplyLanguage;
  model: string | null;
  fallbackUsed: boolean;
  usage: { input: number; cached: number; output: number } | null;
  latencyMs: number;
  error: string | null;
}

function isReasoningModel(model: string): boolean {
  return /^(gpt-5|gpt-6|o\d)/i.test(model);
}

async function callOpenAiOnce(apiKey: string, model: string, messages: Array<{ role: string; content: string }>) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AI_ATTEMPT_TIMEOUT_MS);
  try {
    const body: Record<string, unknown> = { model, messages };
    if (isReasoningModel(model)) {
      body.max_completion_tokens = 1500;
    } else {
      body.max_tokens = 200;
      body.temperature = 0.25;
    }
    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) {
      const errorText = await response.text();
      return { reply: null, usage: null, error: `HTTP ${response.status}: ${errorText.substring(0, 200)}` };
    }
    const data: any = await response.json();
    const reply = String(data?.choices?.[0]?.message?.content ?? '').trim();
    const u = data?.usage || {};
    const usage = {
      input: Number(u.prompt_tokens) || 0,
      cached: Number(u.prompt_tokens_details?.cached_tokens) || 0,
      output: Number(u.completion_tokens) || 0,
    };
    return { reply: reply || null, usage, error: reply ? null : 'empty reply' };
  } catch (err) {
    const aborted = err instanceof Error && err.name === 'AbortError';
    return { reply: null, usage: null, error: aborted ? `timeout after ${AI_ATTEMPT_TIMEOUT_MS} ms` : err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The reply for one customer turn, with what happened (model, tokens, errors) for the
 * decision log. When OpenAI fails it tries the fallback model once; if that fails too the
 * customer gets an honest "the team will reply here" line — never the old bare contact block.
 */
export async function generateWhatsAppReplyDetailed(context: WhatsAppConversationContext): Promise<GeneratedWhatsAppReply> {
  const startedAt = Date.now();
  const personCtx: PersonContext = context.personCtx ?? { role: context.role ?? null, name: context.userName ?? null };
  const replyLanguage = replyLanguageFor(context);
  const decision = decideWhatsAppReply({ ...context, personCtx, replyLanguage });
  const base = { decision, replyLanguage, fallbackUsed: false, usage: null, model: null, error: null };

  if (decision.action !== 'ai' && decision.reply) {
    return { ...base, reply: decision.reply, ok: true, latencyMs: Date.now() - startedAt };
  }

  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    logger.warn('OPENAI_API_KEY not configured; sending the "team will reply" line');
    return { ...base, reply: handoffNoticeText('ai_failed', replyLanguage), ok: false, error: 'OPENAI_API_KEY missing', latencyMs: Date.now() - startedAt };
  }

  const knowledgeContext = buildFalishaKnowledgeContext({
    query: context.text,
    role: personCtx.role || 'all',
    intentId: decision.intentId,
    limit: 3,
  });
  const systemPrompt = buildSystemPrompt(personCtx, context.botFlow, knowledgeContext);
  const messages = [
    { role: 'system', content: systemPrompt },
    ...(context.messageHistory || []).map((msg) => ({ role: msg.role, content: msg.content })),
    { role: 'user', content: context.text },
  ];

  const primary = (process.env.WHATSAPP_OPENAI_MODEL || process.env.OPENAI_MODEL || DEFAULT_REPLY_MODEL).trim();
  const fallback = (process.env.WHATSAPP_OPENAI_FALLBACK_MODEL || DEFAULT_REPLY_MODEL).trim();
  const errors: string[] = [];
  for (const [index, model] of [primary, fallback].entries()) {
    const attempt = await callOpenAiOnce(apiKey, model, messages);
    if (attempt.reply) {
      logger.info('Generated AI reply', { from: context.from, model, fallback: index > 0, replyLength: attempt.reply.length });
      return {
        ...base,
        reply: attempt.reply,
        ok: true,
        model,
        fallbackUsed: index > 0,
        usage: attempt.usage,
        error: errors.length ? errors.join(' | ') : null,
        latencyMs: Date.now() - startedAt,
      };
    }
    errors.push(`${model}: ${attempt.error}`);
    logger.error('OpenAI reply attempt failed', { model, attempt: index + 1, error: attempt.error });
  }

  return {
    ...base,
    reply: handoffNoticeText('ai_failed', replyLanguage),
    ok: false,
    model: fallback,
    fallbackUsed: true,
    error: errors.join(' | '),
    latencyMs: Date.now() - startedAt,
  };
}

/** Text-only wrapper kept for older callers. */
export async function generateWhatsAppReply(context: WhatsAppConversationContext): Promise<string> {
  return (await generateWhatsAppReplyDetailed(context)).reply;
}


/**
 * Determine if a message should get an automated AI reply
 */
export function shouldReplyWithAI(messageData: { type?: string; text?: string; mediaId?: string }): boolean {
  // Don't auto-reply to media messages (CVs, documents) - they're job applications
  if (messageData.mediaId) {
    return false;
  }

  // Only reply to text messages
  if (messageData.type !== 'text' || !messageData.text) {
    return false;
  }

  // Don't reply to very short messages (likely errors or typos)
  if (messageData.text.trim().length < 3) {
    return false;
  }

  return true;
}
