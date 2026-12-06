-- 046_whatsapp_conversation_favorites.sql
-- Each staff member's starred WhatsApp chats (the inbox "Favorites" filter).
-- Only the backend (service role) reads or writes this table.

CREATE TABLE IF NOT EXISTS public.whatsapp_conversation_favorites (
  user_id UUID NOT NULL,
  conversation_id UUID NOT NULL REFERENCES public.whatsapp_conversations(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, conversation_id)
);

ALTER TABLE public.whatsapp_conversation_favorites ENABLE ROW LEVEL SECURITY;
