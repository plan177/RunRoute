-- RunRoute Migration 007: lobby notification outbox

-- lobby_notification_events: one row per lobby event (currently only lobby_created)
CREATE TABLE IF NOT EXISTS public.lobby_notification_events (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    lobby_id    uuid NOT NULL REFERENCES public.run_lobbies(id) ON DELETE CASCADE,
    event_type  text NOT NULL CHECK (event_type IN ('lobby_created')),
    payload     jsonb NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    UNIQUE (lobby_id, event_type)
);

CREATE INDEX IF NOT EXISTS idx_lobby_notification_events_lobby
    ON public.lobby_notification_events (lobby_id);

-- lobby_notification_deliveries: one row per recipient per event
CREATE TABLE IF NOT EXISTS public.lobby_notification_deliveries (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id          uuid NOT NULL REFERENCES public.lobby_notification_events(id) ON DELETE CASCADE,
    recipient_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    status            text NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'processing', 'sent', 'skipped', 'failed')),
    attempts          integer NOT NULL DEFAULT 0,
    last_error        text,
    sent_at           timestamptz,
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now(),
    UNIQUE (event_id, recipient_user_id)
);

DROP TRIGGER IF EXISTS trg_lobby_notification_deliveries_updated_at ON public.lobby_notification_deliveries;
CREATE TRIGGER trg_lobby_notification_deliveries_updated_at
    BEFORE UPDATE ON public.lobby_notification_deliveries
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Worker query: fetch pending deliveries atomically
CREATE INDEX IF NOT EXISTS idx_lobby_notification_deliveries_status
    ON public.lobby_notification_deliveries (status, created_at)
    WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_lobby_notification_deliveries_recipient
    ON public.lobby_notification_deliveries (recipient_user_id);

ALTER TABLE public.lobby_notification_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lobby_notification_deliveries ENABLE ROW LEVEL SECURITY;
