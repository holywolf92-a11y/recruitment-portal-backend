-- 047_whatsapp_assistant_foundations.sql
-- Week 1 of the WhatsApp AI assistant (proposal approved 6 Dec 2026). Everything is additive:
-- today's bot and replies keep working whether or not this has run.
-- Run once in the Supabase SQL editor. Safe to run again.

-- ── Who each chat is with, who owns it, and the assistant's memory ─────────────
ALTER TABLE public.whatsapp_conversations
  ADD COLUMN IF NOT EXISTS contact_type TEXT,
  ADD COLUMN IF NOT EXISTS contact_type_confidence NUMERIC(3,2),
  ADD COLUMN IF NOT EXISTS contact_type_source TEXT NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS contact_type_check BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS assigned_to UUID,
  ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS ai_summary TEXT,
  ADD COLUMN IF NOT EXISTS ai_state JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS last_staff_reply_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'whatsapp_conversations_contact_type_check') THEN
    ALTER TABLE public.whatsapp_conversations
      ADD CONSTRAINT whatsapp_conversations_contact_type_check
      CHECK (contact_type IS NULL OR contact_type IN ('job_seeker','candidate','employer','agency','partner','staff','other','unknown'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'whatsapp_conversations_contact_type_source_check') THEN
    ALTER TABLE public.whatsapp_conversations
      ADD CONSTRAINT whatsapp_conversations_contact_type_source_check
      CHECK (contact_type_source IN ('none','rule','ai','record','staff'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_whatsapp_conversations_contact_type
  ON public.whatsapp_conversations (contact_type, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_whatsapp_conversations_assigned_to
  ON public.whatsapp_conversations (assigned_to) WHERE assigned_to IS NOT NULL;

-- ── One row per automatic reply decision (audit, "why" panel, cost) ────────────
CREATE TABLE IF NOT EXISTS public.wa_ai_decisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID REFERENCES public.whatsapp_conversations(id) ON DELETE CASCADE,
  inbound_message_ids UUID[] NOT NULL DEFAULT '{}',
  engine TEXT NOT NULL,
  action TEXT NOT NULL,
  intent TEXT,
  contact_type TEXT,
  reply_language TEXT,
  model TEXT,
  module TEXT,
  prompt_version TEXT,
  input_tokens INTEGER,
  cached_tokens INTEGER,
  output_tokens INTEGER,
  cost_usd NUMERIC(10,6),
  latency_ms INTEGER,
  output JSONB,
  checks JSONB NOT NULL DEFAULT '[]'::jsonb,
  actions JSONB NOT NULL DEFAULT '[]'::jsonb,
  reply_text TEXT,
  sent BOOLEAN NOT NULL DEFAULT FALSE,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_wa_ai_decisions_conversation ON public.wa_ai_decisions (conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_wa_ai_decisions_created ON public.wa_ai_decisions (created_at DESC);

-- ── Staff corrections: type changes, thumbs up/down, better answers ───────────
CREATE TABLE IF NOT EXISTS public.wa_ai_feedback (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID REFERENCES public.whatsapp_conversations(id) ON DELETE CASCADE,
  message_id UUID,
  decision_id UUID REFERENCES public.wa_ai_decisions(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('contact_type','thumbs_up','thumbs_down','better_answer')),
  ai_value TEXT,
  staff_value TEXT,
  message_excerpt TEXT,
  staff_user_id UUID,
  reviewed BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_wa_ai_feedback_unreviewed ON public.wa_ai_feedback (created_at DESC) WHERE reviewed = FALSE;

-- ── Facts the assistant may state, approved by an admin ───────────────────────
CREATE TABLE IF NOT EXISTS public.wa_knowledge (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  fact_key TEXT NOT NULL,
  body TEXT NOT NULL,
  intents TEXT[] NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','retired')),
  version INTEGER NOT NULL DEFAULT 1,
  approved_by UUID,
  approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (fact_key, version)
);

-- ── Prompt texts with versions, so a change needs no deploy and can be rolled back ──
CREATE TABLE IF NOT EXISTS public.wa_prompt_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  prompt_key TEXT NOT NULL,
  body TEXT NOT NULL,
  version INTEGER NOT NULL,
  active BOOLEAN NOT NULL DEFAULT FALSE,
  notes TEXT,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (prompt_key, version)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_wa_prompt_versions_one_active
  ON public.wa_prompt_versions (prompt_key) WHERE active;

-- Only the backend (service role) reads or writes these tables.
ALTER TABLE public.wa_ai_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.wa_ai_feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.wa_knowledge ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.wa_prompt_versions ENABLE ROW LEVEL SECURITY;
