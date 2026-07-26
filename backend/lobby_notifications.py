import json
import logging
from datetime import datetime, timedelta, timezone
from typing import Optional
from uuid import UUID

from .database import get_db_pool

logger = logging.getLogger(__name__)

MAX_ATTEMPTS = 3
STALE_PROCESSING_TIMEOUT_MINUTES = 5
BATCH_LIMIT = 20


async def create_lobby_created_event(
    conn,
    lobby_id: UUID,
    organizer_display_name: Optional[str],
    title: str,
    starts_at: datetime,
    city: str,
    area_label: Optional[str],
    distance_m: Optional[int],
) -> Optional[UUID]:
    """Insert a lobby_created event into the outbox.

    Uses ON CONFLICT DO NOTHING for idempotency.
    Returns the event id (new or existing).
    """
    payload = json.dumps({
        "lobby_id": str(lobby_id),
        "organizer_display_name": organizer_display_name or "",
        "title": title,
        "starts_at": starts_at.isoformat(),
        "city": city,
        "area_label": area_label or "",
        "distance_m": distance_m,
    })

    row = await conn.fetchrow(
        """
        INSERT INTO public.lobby_notification_events (lobby_id, event_type, payload)
        VALUES ($1, 'lobby_created', $2::jsonb)
        ON CONFLICT (lobby_id, event_type) DO UPDATE
            SET payload = EXCLUDED.payload
        RETURNING id
        """,
        lobby_id,
        payload,
    )
    return row["id"] if row else None


async def create_deliveries_for_subscribers(
    conn,
    event_id: UUID,
    organizer_id: UUID,
) -> int:
    """Create delivery rows for all eligible subscribers.

    Eligible: active users who follow the organizer, have
    run_notifications_enabled = true, and are NOT the organizer.

    Returns the number of deliveries created (0 if none).
    """
    result = await conn.execute(
        """
        INSERT INTO public.lobby_notification_deliveries (event_id, recipient_user_id)
        SELECT $1, f.follower_id
        FROM public.follows f
        JOIN public.users u ON u.id = f.follower_id AND u.is_active = true
        WHERE f.following_id = $2
          AND f.run_notifications_enabled = true
          AND f.follower_id <> $2
        ON CONFLICT (event_id, recipient_user_id) DO NOTHING
        """,
        event_id,
        organizer_id,
    )
    # result is like "INSERT 0 5" — extract count from command tag
    count = int(result.split()[-1]) if result and result.startswith("INSERT") else 0
    return count


async def recover_stale_lobby_processing() -> int:
    """Reset lobby deliveries stuck in 'processing' after a restart."""
    pool = get_db_pool()
    async with pool.acquire() as conn:
        threshold = datetime.now(timezone.utc) - timedelta(minutes=STALE_PROCESSING_TIMEOUT_MINUTES)

        recovered = await conn.fetchval(
            """
            WITH updated AS (
                UPDATE public.lobby_notification_deliveries
                SET status = 'pending'
                WHERE status = 'processing'
                  AND updated_at < $1
                  AND attempts < $2
                RETURNING 1
            )
            SELECT COUNT(*) FROM updated
            """,
            threshold,
            MAX_ATTEMPTS,
        )

        failed = await conn.fetchval(
            """
            WITH updated AS (
                UPDATE public.lobby_notification_deliveries
                SET status = 'failed', last_error = 'stale_after_restart'
                WHERE status = 'processing'
                  AND updated_at < $1
                  AND attempts >= $2
                RETURNING 1
            )
            SELECT COUNT(*) FROM updated
            """,
            threshold,
            MAX_ATTEMPTS,
        )

        total = (recovered or 0) + (failed or 0)
        if total > 0:
            logger.info(
                "Recovered %d stale lobby deliveries (%d pending, %d failed)",
                total, recovered or 0, failed or 0,
            )
        return total


async def fetch_pending_lobby_deliveries(limit: int = BATCH_LIMIT) -> list[dict]:
    """Atomically claim pending lobby deliveries using FOR UPDATE SKIP LOCKED."""
    pool = get_db_pool()
    async with pool.acquire() as conn:
        async with conn.transaction():
            rows = await conn.fetch(
                """
                SELECT d.id, d.event_id, d.recipient_user_id, d.attempts,
                       e.lobby_id, e.payload
                FROM public.lobby_notification_deliveries d
                JOIN public.lobby_notification_events e ON e.id = d.event_id
                WHERE d.status = 'pending'
                ORDER BY d.created_at ASC
                LIMIT $1
                FOR UPDATE OF d SKIP LOCKED
                """,
                limit,
            )

            if not rows:
                return []

            ids = [r["id"] for r in rows]
            await conn.execute(
                """
                UPDATE public.lobby_notification_deliveries
                SET status = 'processing', attempts = attempts + 1
                WHERE id = ANY($1::uuid[])
                """,
                ids,
            )

    return [dict(r) for r in rows]


async def verify_lobby_delivery_valid(delivery_id: UUID) -> Optional[dict]:
    """Pre-send verification: subscription, notifications, lobby status, timing.

    Returns the delivery dict if valid, None if should be skipped.
    """
    pool = get_db_pool()
    async with pool.acquire() as conn:
        row = await conn.fetchrow(
            """
            SELECT d.id, d.event_id, d.recipient_user_id, d.status,
                   e.lobby_id, e.payload, recipient.telegram_user_id
            FROM public.lobby_notification_deliveries d
            JOIN public.lobby_notification_events e ON e.id = d.event_id
            JOIN public.run_lobbies l ON l.id = e.lobby_id
            JOIN public.users recipient
              ON recipient.id = d.recipient_user_id
             AND recipient.is_active = true
             AND recipient.telegram_user_id IS NOT NULL
            JOIN public.users organizer
              ON organizer.id = l.organizer_id
             AND organizer.is_active = true
            JOIN public.profiles organizer_profile
              ON organizer_profile.user_id = organizer.id
             AND organizer_profile.is_public = true
            JOIN public.follows f ON f.follower_id = d.recipient_user_id
                                 AND f.following_id = l.organizer_id
            WHERE d.id = $1
              AND d.status = 'processing'
              AND f.run_notifications_enabled = true
              AND l.status = 'open'
              AND l.starts_at > now()
            """,
            delivery_id,
        )
    return dict(row) if row else None


async def mark_lobby_delivery_sent(delivery_id: UUID) -> None:
    """Mark a lobby delivery as successfully sent."""
    pool = get_db_pool()
    async with pool.acquire() as conn:
        await conn.execute(
            """
            UPDATE public.lobby_notification_deliveries
            SET status = 'sent', sent_at = now(), last_error = NULL
            WHERE id = $1
            """,
            delivery_id,
        )


async def mark_lobby_delivery_skipped(delivery_id: UUID) -> None:
    """Mark a lobby delivery as skipped (no longer valid)."""
    pool = get_db_pool()
    async with pool.acquire() as conn:
        await conn.execute(
            """
            UPDATE public.lobby_notification_deliveries
            SET status = 'skipped', last_error = NULL
            WHERE id = $1
            """,
            delivery_id,
        )


async def mark_lobby_delivery_failed(delivery_id: UUID, error: str) -> None:
    """Mark a lobby delivery as failed. If max attempts reached, set to 'failed'."""
    pool = get_db_pool()
    async with pool.acquire() as conn:
        await conn.execute(
            """
            UPDATE public.lobby_notification_deliveries
            SET last_error = $2,
                status = CASE
                    WHEN attempts >= $3 THEN 'failed'
                    ELSE 'pending'
                END
            WHERE id = $1
            """,
            delivery_id,
            error[:500],
            MAX_ATTEMPTS,
        )
