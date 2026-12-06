/**
 * Strict JSON schema for every assistant reply (proposal section 15; same as the simulation).
 * OpenAI's strict structured output guarantees the shape; code then checks the content.
 */

export const CONTACT_TYPE_VALUES = ['job_seeker', 'candidate', 'employer', 'agency', 'partner', 'staff', 'other', 'unknown'] as const;
export const INTENT_VALUES = [
  'greeting', 'job_search', 'cv_or_documents', 'application_status', 'fees_or_payment', 'visa_medical_travel',
  'employer_requirement', 'agency_partnership', 'partner_support', 'complaint_or_problem', 'contact_or_office',
  'identity_question', 'closing', 'other',
] as const;
export const ACTION_VALUES = ['save_candidate', 'save_employer_lead', 'save_agency_lead', 'send_job_matches', 'send_portal_link'] as const;
export const HANDOFF_REASONS = [
  'asked_for_person', 'money', 'complaint', 'worker_abroad_problem', 'possible_fraud', 'case_details',
  'employer_commercial', 'agency_partnership', 'not_resolved',
] as const;

export type AssistantContactType = (typeof CONTACT_TYPE_VALUES)[number];
export type AssistantIntent = (typeof INTENT_VALUES)[number];
export type AssistantAction = (typeof ACTION_VALUES)[number];
export type HandoffReasonValue = (typeof HANDOFF_REASONS)[number];

export interface AssistantFields {
  full_name: string | null;
  trade: string | null;
  experience_years: number | null;
  preferred_countries: string[] | null;
  current_city: string | null;
  company_name: string | null;
  employer_country: string | null;
  employer_city: string | null;
  roles: Array<{ trade: string; quantity: number | null }> | null;
  salary_offered: string | null;
  start_date: string | null;
  agency_name: string | null;
  agency_licence: string | null;
  agency_wants: string | null;
}

export interface AssistantOutput {
  reply: string;
  reply_language: 'roman_urdu' | 'urdu' | 'english' | 'arabic' | 'other';
  contact_type: AssistantContactType;
  contact_type_confidence: number;
  intent: AssistantIntent;
  fields_to_save: AssistantFields;
  actions: AssistantAction[];
  handoff: {
    needed: boolean;
    reason: HandoffReasonValue | null;
    urgency: 'normal' | 'high' | 'urgent';
    note_for_staff: string | null;
  };
  buttons: string[];
  summary_update: string | null;
}

const nullable = (type: string) => ({ type: [type, 'null'] });

export const REPLY_SCHEMA = {
  name: 'falisha_whatsapp_reply',
  strict: true,
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['reply', 'reply_language', 'contact_type', 'contact_type_confidence', 'intent', 'fields_to_save', 'actions', 'handoff', 'buttons', 'summary_update'],
    properties: {
      reply: { type: 'string', description: 'Exact WhatsApp text to send. Empty only for a pure closing message.' },
      reply_language: { type: 'string', enum: ['roman_urdu', 'urdu', 'english', 'arabic', 'other'] },
      contact_type: { type: 'string', enum: [...CONTACT_TYPE_VALUES] },
      contact_type_confidence: { type: 'number', description: '0 to 1' },
      intent: { type: 'string', enum: [...INTENT_VALUES] },
      fields_to_save: {
        type: 'object',
        additionalProperties: false,
        required: [
          'full_name', 'trade', 'experience_years', 'preferred_countries', 'current_city', 'company_name', 'employer_country',
          'employer_city', 'roles', 'salary_offered', 'start_date', 'agency_name', 'agency_licence', 'agency_wants',
        ],
        properties: {
          full_name: nullable('string'),
          trade: nullable('string'),
          experience_years: nullable('number'),
          preferred_countries: { type: ['array', 'null'], items: { type: 'string' } },
          current_city: nullable('string'),
          company_name: nullable('string'),
          employer_country: nullable('string'),
          employer_city: nullable('string'),
          roles: {
            type: ['array', 'null'],
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['trade', 'quantity'],
              properties: { trade: { type: 'string' }, quantity: { type: ['integer', 'null'] } },
            },
          },
          salary_offered: nullable('string'),
          start_date: nullable('string'),
          agency_name: nullable('string'),
          agency_licence: nullable('string'),
          agency_wants: nullable('string'),
        },
      },
      actions: { type: 'array', items: { type: 'string', enum: [...ACTION_VALUES] } },
      handoff: {
        type: 'object',
        additionalProperties: false,
        required: ['needed', 'reason', 'urgency', 'note_for_staff'],
        properties: {
          needed: { type: 'boolean' },
          reason: { type: ['string', 'null'], enum: [...HANDOFF_REASONS, null] },
          urgency: { type: 'string', enum: ['normal', 'high', 'urgent'] },
          note_for_staff: { type: ['string', 'null'], description: 'One line for staff: what they need and what was already said.' },
        },
      },
      buttons: { type: 'array', items: { type: 'string' }, description: '0-3 quick-reply titles, max 20 characters each. Usually empty.' },
      summary_update: { type: ['string', 'null'], description: 'One line to add to the running summary when something important changed, else null.' },
    },
  },
} as const;
