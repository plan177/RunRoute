import asyncio
import json
import sys
import pytest
from unittest.mock import patch, AsyncMock, MagicMock
from httpx import AsyncClient, ASGITransport


BOT_TOKEN = "test-bot-token-123"


def _reload_bot():
    if 'bot' in sys.modules:
        del sys.modules['bot']
    import bot
    return bot


def _make_init_data(user_id=123456, username="testuser"):
    import hashlib, hmac, time
    from urllib.parse import urlencode
    auth_date = int(time.time())
    user_data = {"id": user_id, "username": username, "first_name": "Test", "last_name": "User", "language_code": "ru"}
    raw = {"user": json.dumps(user_data), "auth_date": str(auth_date)}
    data_check_string = "\n".join(f"{k}={v}" for k, v in sorted(raw.items()))
    secret_key = hmac.new(b"WebAppData", BOT_TOKEN.encode(), hashlib.sha256).digest()
    raw["hash"] = hmac.new(secret_key, data_check_string.encode(), hashlib.sha256).hexdigest()
    return urlencode(raw)


def _mock_auth_settings():
    mock = MagicMock()
    mock.BOT_TOKEN = MagicMock()
    mock.BOT_TOKEN.get_secret_value.return_value = BOT_TOKEN
    mock.TELEGRAM_AUTH_MAX_AGE_SECONDS = 86400
    return mock


def _mock_user():
    return {"id": "00000000-0000-0000-0000-000000000001", "telegram_user_id": 123456,
            "telegram_username": "testuser", "first_name": "Test", "last_name": "User",
            "language_code": "ru", "telegram_photo_url": None}


def _clear_rate_limit():
    from backend.main import RATE_LIMIT_STORE
    RATE_LIMIT_STORE.clear()


def _valid_lobby_payload(**overrides):
    payload = {"title": "Morning Run", "run_type": "easy", "starts_at": "2027-12-01T09:00:00+03:00",
               "city": "Moscow", "meeting_lat": 55.75, "meeting_lng": 37.62, "capacity": 10}
    payload.update(overrides)
    return payload


class _FakeAsyncCtx:
    def __init__(self, conn):
        self._conn = conn
    async def __aenter__(self):
        return self._conn
    async def __aexit__(self, *a):
        pass


class _FakeConn:
    def __init__(self, fetchrow_return=None, fetchval_return=None, fetch_return=None, execute_return="INSERT 0 0"):
        self._fetchrow = fetchrow_return
        self._fetchval = fetchval_return
        self._fetch_return = fetch_return
        self._execute_return = execute_return
        self._execute_calls = []

    async def fetchrow(self, sql, *args):
        return self._fetchrow

    async def fetchval(self, sql, *args):
        return self._fetchval

    async def fetch(self, sql, *args):
        if self._fetch_return is not None:
            return self._fetch_return
        return [self._fetchrow] if self._fetchrow else []

    async def execute(self, sql, *args):
        self._execute_calls.append((sql, args))
        return self._execute_return

    def transaction(self):
        return _FakeAsyncCtx(self)

    def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        pass


class _FakePool:
    def __init__(self, conn):
        self._conn = conn

    def acquire(self):
        return _FakeAsyncCtx(self._conn)


# --- Migration tests ---


def test_migration_007_creates_lobby_notification_events():
    assert "CREATE TABLE IF NOT EXISTS public.lobby_notification_events" in \
        open("backend/migrations/007_lobby_notification_outbox.sql").read()


def test_migration_007_creates_lobby_notification_deliveries():
    assert "CREATE TABLE IF NOT EXISTS public.lobby_notification_deliveries" in \
        open("backend/migrations/007_lobby_notification_outbox.sql").read()


def test_migration_007_event_type_check():
    sql = open("backend/migrations/007_lobby_notification_outbox.sql").read()
    assert "'lobby_created'" in sql


def test_migration_007_delivery_status_check():
    sql = open("backend/migrations/007_lobby_notification_outbox.sql").read()
    for st in ("pending", "processing", "sent", "skipped", "failed"):
        assert f"'{st}'" in sql


def test_migration_007_unique_event():
    assert "UNIQUE (lobby_id, event_type)" in open("backend/migrations/007_lobby_notification_outbox.sql").read()


def test_migration_007_unique_delivery():
    assert "UNIQUE (event_id, recipient_user_id)" in open("backend/migrations/007_lobby_notification_outbox.sql").read()


def test_migration_007_indexes():
    sql = open("backend/migrations/007_lobby_notification_outbox.sql").read()
    assert "idx_lobby_notification_deliveries_status" in sql
    assert "idx_lobby_notification_deliveries_recipient" in sql
    assert "idx_lobby_notification_events_lobby" in sql


def test_migration_007_trigger_idempotent():
    sql = open("backend/migrations/007_lobby_notification_outbox.sql").read()
    assert "DROP TRIGGER IF EXISTS trg_lobby_notification_deliveries_updated_at" in sql


def test_migration_007_rls_enabled():
    sql = open("backend/migrations/007_lobby_notification_outbox.sql").read()
    assert sql.count("ENABLE ROW LEVEL SECURITY") >= 2


def test_migration_007_no_public_policies():
    assert "CREATE POLICY" not in open("backend/migrations/007_lobby_notification_outbox.sql").read()


def test_migration_007_fk_event_to_lobby():
    sql = open("backend/migrations/007_lobby_notification_outbox.sql").read()
    assert "REFERENCES public.run_lobbies(id) ON DELETE CASCADE" in sql


def test_migration_007_fk_delivery_to_event():
    sql = open("backend/migrations/007_lobby_notification_outbox.sql").read()
    assert "REFERENCES public.lobby_notification_events(id) ON DELETE CASCADE" in sql


def test_migration_007_fk_delivery_to_user():
    sql = open("backend/migrations/007_lobby_notification_outbox.sql").read()
    assert "REFERENCES public.users(id) ON DELETE CASCADE" in sql


# --- Event and delivery creation tests (unit) ---


@pytest.mark.asyncio
async def test_create_lobby_created_event_inserts_event():
    from backend.lobby_notifications import create_lobby_created_event
    from datetime import datetime, timezone
    from uuid import uuid4

    fake_event_id = uuid4()
    conn = _FakeConn(fetchrow_return={"id": fake_event_id})
    lobby_id = uuid4()
    result = await create_lobby_created_event(
        conn, lobby_id=lobby_id, organizer_display_name="Test",
        title="Morning Run", starts_at=datetime(2027, 1, 1, tzinfo=timezone.utc),
        city="Moscow", area_label=None, distance_m=10000,
    )
    assert result == fake_event_id


@pytest.mark.asyncio
async def test_create_lobby_created_event_payload_safe():
    from backend.lobby_notifications import create_lobby_created_event
    from datetime import datetime, timezone
    from uuid import uuid4
    import json

    captured_sql = []
    captured_args = []

    class CapturingConn(_FakeConn):
        async def fetchrow(self, sql, *args):
            captured_sql.append(sql)
            captured_args.extend(args)
            return await super().fetchrow(sql, *args)

    conn = CapturingConn(fetchrow_return={"id": uuid4()})
    await create_lobby_created_event(
        conn, lobby_id=uuid4(), organizer_display_name="Alex",
        title="10 km", starts_at=datetime(2027, 1, 1, tzinfo=timezone.utc),
        city="Amsterdam", area_label="Vondelpark", distance_m=10000,
    )

    payload_json = captured_args[1]
    payload = json.loads(payload_json)
    assert "lobby_id" in payload
    assert "organizer_display_name" in payload
    assert "title" in payload
    assert "starts_at" in payload
    assert "city" in payload
    assert "area_label" in payload
    assert "distance_m" in payload
    # No secrets
    for key in ("telegram_user_id", "telegram_username", "DATABASE_URL", "BOT_TOKEN"):
        assert key not in payload
    # No coordinates
    assert "meeting_lat" not in payload
    assert "meeting_lng" not in payload


@pytest.mark.asyncio
async def test_create_deliveries_for_subscribers_creates_rows():
    from backend.lobby_notifications import create_deliveries_for_subscribers
    from uuid import uuid4

    conn = _FakeConn(execute_return="INSERT 0 3")
    count = await create_deliveries_for_subscribers(conn, event_id=uuid4(), organizer_id=uuid4())
    assert count == 3


@pytest.mark.asyncio
async def test_create_deliveries_for_subscribers_zero():
    from backend.lobby_notifications import create_deliveries_for_subscribers
    from uuid import uuid4

    conn = _FakeConn(execute_return="INSERT 0 0")
    count = await create_deliveries_for_subscribers(conn, event_id=uuid4(), organizer_id=uuid4())
    assert count == 0


@pytest.mark.asyncio
async def test_create_deliveries_includes_private_active_subscriber():
    from backend.lobby_notifications import create_deliveries_for_subscribers
    from uuid import uuid4

    conn = _FakeConn(execute_return="INSERT 0 1")
    count = await create_deliveries_for_subscribers(
        conn, event_id=uuid4(), organizer_id=uuid4(),
    )

    sql = conn._execute_calls[0][0].lower()
    assert count == 1
    assert "join public.profiles" not in sql
    assert "u.is_active = true" in sql
    assert "f.run_notifications_enabled = true" in sql
    assert "f.follower_id <> $2" in sql


# --- create_lobby integration with notifications ---


@pytest.mark.asyncio
async def test_create_lobby_creates_event_and_deliveries():
    from backend.lobbies import create_lobby
    from datetime import datetime, timezone
    from uuid import uuid4

    organizer_id = uuid4()
    lobby_id = uuid4()
    event_id = uuid4()
    lobby_row = {
        "id": lobby_id, "organizer_id": organizer_id, "saved_route_id": None,
        "title": "Morning Run", "run_type": "easy",
        "starts_at": datetime(2027, 1, 1, tzinfo=timezone.utc),
        "city": "Moscow", "area_label": None, "meeting_lat": 55.75, "meeting_lng": 37.62,
        "distance_m": None, "pace_min_sec_per_km": None, "pace_max_sec_per_km": None,
        "duration_minutes": None, "capacity": 10, "description": None, "status": "open",
        "created_at": datetime(2027, 1, 1, tzinfo=timezone.utc),
        "updated_at": datetime(2027, 1, 1, tzinfo=timezone.utc),
    }

    conn = _FakeConn(fetchrow_return=lobby_row, fetchval_return=True, execute_return="INSERT 0 2")
    pool = _FakePool(conn)

    with patch("backend.lobbies.get_db_pool", return_value=pool), \
         patch("backend.lobbies.create_lobby_created_event", new_callable=AsyncMock, return_value=event_id) as mock_event, \
         patch("backend.lobbies.create_deliveries_for_subscribers", new_callable=AsyncMock, return_value=2) as mock_del:
        result = await create_lobby(
            organizer_id=organizer_id, title="Morning Run", run_type="easy",
            starts_at=datetime(2027, 1, 1, tzinfo=timezone.utc),
            city="Moscow", meeting_lat=55.75, meeting_lng=37.62,
        )

    assert result["title"] == "Morning Run"
    mock_event.assert_called_once()
    mock_del.assert_called_once_with(conn, event_id=event_id, organizer_id=organizer_id)


@pytest.mark.asyncio
async def test_create_lobby_no_event_for_private_profile():
    from backend.lobbies import create_lobby
    from datetime import datetime, timezone
    from uuid import uuid4

    conn = _FakeConn(fetchval_return=False)
    pool = _FakePool(conn)

    with patch("backend.lobbies.get_db_pool", return_value=pool), \
         patch("backend.lobbies.create_lobby_created_event", new_callable=AsyncMock) as mock_event:
        result = await create_lobby(
            organizer_id=uuid4(), title="X", run_type="easy",
            starts_at=datetime(2027, 1, 1, tzinfo=timezone.utc),
            city="Moscow", meeting_lat=55.75, meeting_lng=37.62,
        )

    assert result == {"error": "private_profile"}
    mock_event.assert_not_called()


# --- Worker unit tests ---


@pytest.mark.asyncio
async def test_fetch_pending_lobby_deliveries_returns_list():
    from backend.lobby_notifications import fetch_pending_lobby_deliveries
    from uuid import uuid4
    from datetime import datetime, timezone

    delivery = {
        "id": uuid4(), "event_id": uuid4(),
        "recipient_user_id": uuid4(), "attempts": 0,
        "lobby_id": uuid4(),
        "payload": json.dumps({"title": "Run"}),
    }
    conn = _FakeConn(fetch_return=[delivery])
    pool = _FakePool(conn)

    with patch("backend.lobby_notifications.get_db_pool", return_value=pool):
        result = await fetch_pending_lobby_deliveries(limit=5)

    assert len(result) == 1
    assert "telegram_user_id" not in result[0]


@pytest.mark.asyncio
async def test_fetch_pending_lobby_deliveries_empty():
    from backend.lobby_notifications import fetch_pending_lobby_deliveries

    conn = _FakeConn(fetch_return=[])
    pool = _FakePool(conn)

    with patch("backend.lobby_notifications.get_db_pool", return_value=pool):
        result = await fetch_pending_lobby_deliveries()

    assert result == []


@pytest.mark.asyncio
async def test_verify_lobby_delivery_valid_returns_dict():
    from backend.lobby_notifications import verify_lobby_delivery_valid
    from uuid import uuid4

    row = {"id": uuid4(), "event_id": uuid4(), "recipient_user_id": uuid4(),
           "status": "processing", "lobby_id": uuid4(), "payload": "{}"}
    conn = _FakeConn(fetchrow_return=row)
    pool = _FakePool(conn)

    with patch("backend.lobby_notifications.get_db_pool", return_value=pool):
        result = await verify_lobby_delivery_valid(row["id"])

    assert result is not None


@pytest.mark.asyncio
async def test_verify_lobby_delivery_invalid_returns_none():
    from backend.lobby_notifications import verify_lobby_delivery_valid
    from uuid import uuid4

    conn = _FakeConn(fetchrow_return=None)
    pool = _FakePool(conn)

    with patch("backend.lobby_notifications.get_db_pool", return_value=pool):
        result = await verify_lobby_delivery_valid(uuid4())

    assert result is None


@pytest.mark.asyncio
async def test_mark_lobby_delivery_sent():
    from backend.lobby_notifications import mark_lobby_delivery_sent
    from uuid import uuid4

    conn = _FakeConn()
    pool = _FakePool(conn)

    with patch("backend.lobby_notifications.get_db_pool", return_value=pool):
        await mark_lobby_delivery_sent(uuid4())

    assert len(conn._execute_calls) == 1


@pytest.mark.asyncio
async def test_mark_lobby_delivery_skipped():
    from backend.lobby_notifications import mark_lobby_delivery_skipped
    from uuid import uuid4

    conn = _FakeConn()
    pool = _FakePool(conn)

    with patch("backend.lobby_notifications.get_db_pool", return_value=pool):
        await mark_lobby_delivery_skipped(uuid4())

    assert len(conn._execute_calls) == 1


@pytest.mark.asyncio
async def test_mark_lobby_delivery_failed_retry():
    from backend.lobby_notifications import mark_lobby_delivery_failed
    from uuid import uuid4

    conn = _FakeConn()
    pool = _FakePool(conn)

    with patch("backend.lobby_notifications.get_db_pool", return_value=pool):
        await mark_lobby_delivery_failed(uuid4(), "telegram_forbidden")

    assert len(conn._execute_calls) == 1
    sql = conn._execute_calls[0][0]
    assert "CASE" in sql


@pytest.mark.asyncio
async def test_mark_lobby_delivery_failed_permanent():
    """When attempts >= MAX_ATTEMPTS, status should go to 'failed'."""
    from backend.lobby_notifications import mark_lobby_delivery_failed, MAX_ATTEMPTS
    from uuid import uuid4

    conn = _FakeConn()
    pool = _FakePool(conn)

    with patch("backend.lobby_notifications.get_db_pool", return_value=pool):
        await mark_lobby_delivery_failed(uuid4(), "telegram_forbidden")

    sql = conn._execute_calls[0][0]
    assert "attempts >= $3" in sql
    assert "'failed'" in sql


@pytest.mark.asyncio
async def test_recover_stale_lobby_processing():
    from backend.lobby_notifications import recover_stale_lobby_processing

    conn = _FakeConn(fetchval_return=2)
    pool = _FakePool(conn)

    with patch("backend.lobby_notifications.get_db_pool", return_value=pool):
        total = await recover_stale_lobby_processing()

    assert total == 4  # 2 recovered + 2 failed


@pytest.mark.asyncio
async def test_recover_stale_lobby_processing_nothing():
    from backend.lobby_notifications import recover_stale_lobby_processing

    conn = _FakeConn(fetchval_return=0)
    pool = _FakePool(conn)

    with patch("backend.lobby_notifications.get_db_pool", return_value=pool):
        total = await recover_stale_lobby_processing()

    assert total == 0


# --- process_due_lobby_notifications_once tests ---


def _make_lobby_delivery():
    from datetime import datetime, timezone
    from uuid import uuid4
    return {
        "id": uuid4(),
        "event_id": uuid4(),
        "recipient_user_id": uuid4(),
        "attempts": 0,
        "lobby_id": uuid4(),
        "payload": json.dumps({
            "lobby_id": str(uuid4()),
            "organizer_display_name": "Alex",
            "title": "10 km",
            "starts_at": "2027-01-01T12:00:00+00:00",
            "city": "Amsterdam",
            "area_label": "Vondelpark",
            "distance_m": 10000,
        }),
        "telegram_user_id": 999999,
    }


@pytest.mark.asyncio
async def test_process_lobby_notifications_sends_message():
    bot_mod = _reload_bot()
    mock_bot = MagicMock()
    mock_bot.send_message = AsyncMock()
    delivery = _make_lobby_delivery()

    with patch("backend.lobby_notifications.recover_stale_lobby_processing", new_callable=AsyncMock), \
         patch("backend.lobby_notifications.fetch_pending_lobby_deliveries", new_callable=AsyncMock, return_value=[delivery]), \
         patch("backend.lobby_notifications.verify_lobby_delivery_valid", new_callable=AsyncMock, return_value=delivery), \
         patch("backend.lobby_notifications.mark_lobby_delivery_sent", new_callable=AsyncMock) as mock_sent, \
         patch("backend.lobby_notifications.mark_lobby_delivery_skipped", new_callable=AsyncMock), \
         patch("backend.lobby_notifications.mark_lobby_delivery_failed", new_callable=AsyncMock):
        count = await bot_mod.process_due_lobby_notifications_once(mock_bot)

    assert count == 1
    mock_bot.send_message.assert_called_once()
    mock_sent.assert_called_once_with(delivery["id"])


@pytest.mark.asyncio
async def test_process_lobby_notifications_uses_fresh_verified_telegram_user_id():
    bot_mod = _reload_bot()
    mock_bot = MagicMock()
    mock_bot.send_message = AsyncMock()
    delivery = _make_lobby_delivery()
    delivery["telegram_user_id"] = 111111
    verified = {**delivery, "telegram_user_id": 222222}

    with patch("backend.lobby_notifications.recover_stale_lobby_processing", new_callable=AsyncMock), \
         patch("backend.lobby_notifications.fetch_pending_lobby_deliveries", new_callable=AsyncMock, return_value=[delivery]), \
         patch("backend.lobby_notifications.verify_lobby_delivery_valid", new_callable=AsyncMock, return_value=verified), \
         patch("backend.lobby_notifications.mark_lobby_delivery_sent", new_callable=AsyncMock), \
         patch("backend.lobby_notifications.mark_lobby_delivery_skipped", new_callable=AsyncMock), \
         patch("backend.lobby_notifications.mark_lobby_delivery_failed", new_callable=AsyncMock):
        await bot_mod.process_due_lobby_notifications_once(mock_bot)

    assert mock_bot.send_message.await_args.kwargs["chat_id"] == 222222


@pytest.mark.asyncio
async def test_process_lobby_notifications_skips_invalid():
    bot_mod = _reload_bot()
    mock_bot = MagicMock()
    delivery = _make_lobby_delivery()

    with patch("backend.lobby_notifications.recover_stale_lobby_processing", new_callable=AsyncMock), \
         patch("backend.lobby_notifications.fetch_pending_lobby_deliveries", new_callable=AsyncMock, return_value=[delivery]), \
         patch("backend.lobby_notifications.verify_lobby_delivery_valid", new_callable=AsyncMock, return_value=None), \
         patch("backend.lobby_notifications.mark_lobby_delivery_sent", new_callable=AsyncMock), \
         patch("backend.lobby_notifications.mark_lobby_delivery_skipped", new_callable=AsyncMock) as mock_skip, \
         patch("backend.lobby_notifications.mark_lobby_delivery_failed", new_callable=AsyncMock):
        count = await bot_mod.process_due_lobby_notifications_once(mock_bot)

    assert count == 0
    mock_bot.send_message.assert_not_called()
    mock_skip.assert_called_once_with(delivery["id"])


@pytest.mark.asyncio
async def test_process_lobby_notifications_telegram_error():
    from telegram.error import Forbidden
    bot_mod = _reload_bot()
    mock_bot = MagicMock()
    mock_bot.send_message.side_effect = Forbidden("forbidden")
    delivery = _make_lobby_delivery()

    with patch("backend.lobby_notifications.recover_stale_lobby_processing", new_callable=AsyncMock), \
         patch("backend.lobby_notifications.fetch_pending_lobby_deliveries", new_callable=AsyncMock, return_value=[delivery]), \
         patch("backend.lobby_notifications.verify_lobby_delivery_valid", new_callable=AsyncMock, return_value=delivery), \
         patch("backend.lobby_notifications.mark_lobby_delivery_sent", new_callable=AsyncMock), \
         patch("backend.lobby_notifications.mark_lobby_delivery_skipped", new_callable=AsyncMock), \
         patch("backend.lobby_notifications.mark_lobby_delivery_failed", new_callable=AsyncMock) as mock_fail:
        count = await bot_mod.process_due_lobby_notifications_once(mock_bot)

    assert count == 0
    mock_fail.assert_called_once_with(delivery["id"], "telegram_forbidden")


@pytest.mark.asyncio
async def test_process_lobby_notifications_no_pii_in_log(caplog):
    import logging
    bot_mod = _reload_bot()
    mock_bot = MagicMock()
    mock_bot.send_message.side_effect = RuntimeError("password=secret123 host=db.internal")
    delivery = _make_lobby_delivery()

    with patch("backend.lobby_notifications.recover_stale_lobby_processing", new_callable=AsyncMock), \
         patch("backend.lobby_notifications.fetch_pending_lobby_deliveries", new_callable=AsyncMock, return_value=[delivery]), \
         patch("backend.lobby_notifications.verify_lobby_delivery_valid", new_callable=AsyncMock, return_value=delivery), \
         patch("backend.lobby_notifications.mark_lobby_delivery_sent", new_callable=AsyncMock), \
         patch("backend.lobby_notifications.mark_lobby_delivery_skipped", new_callable=AsyncMock), \
         patch("backend.lobby_notifications.mark_lobby_delivery_failed", new_callable=AsyncMock):
        with caplog.at_level(logging.ERROR, logger="bot"):
            await bot_mod.process_due_lobby_notifications_once(mock_bot)

    assert "secret123" not in caplog.text


@pytest.mark.asyncio
async def test_process_lobby_notifications_empty_batch():
    bot_mod = _reload_bot()
    mock_bot = MagicMock()

    with patch("backend.lobby_notifications.recover_stale_lobby_processing", new_callable=AsyncMock), \
         patch("backend.lobby_notifications.fetch_pending_lobby_deliveries", new_callable=AsyncMock, return_value=[]):
        count = await bot_mod.process_due_lobby_notifications_once(mock_bot)

    assert count == 0
    mock_bot.send_message.assert_not_called()


# --- Message format tests ---


def test_format_lobby_notification_message_full():
    bot_mod = _reload_bot()
    payload = {
        "organizer_display_name": "Алексей",
        "title": "Лёгкие 10 км",
        "starts_at": "2026-07-28T18:30:00+00:00",
        "city": "Amsterdam",
        "area_label": "Vondelpark",
        "distance_m": 10000,
    }
    text = bot_mod._format_lobby_notification_message(payload)
    assert "Алексей" in text
    assert "Лёгкие 10 км" in text
    assert "28.07.2026 18:30 UTC" in text
    assert "Amsterdam" in text
    assert "Vondelpark" in text
    assert "10.0 км" in text
    assert "Новая совместная пробежка" in text


def test_format_lobby_notification_message_minimal():
    bot_mod = _reload_bot()
    payload = {
        "organizer_display_name": "",
        "title": "Run",
        "starts_at": "2026-07-28T18:30:00+00:00",
        "city": "Moscow",
        "area_label": "",
        "distance_m": None,
    }
    text = bot_mod._format_lobby_notification_message(payload)
    assert "Пользователь" in text  # fallback for empty display name
    assert "Moscow" in text
    assert "Район:" not in text
    assert "Дистанция:" not in text


def test_format_lobby_notification_message_no_distance():
    bot_mod = _reload_bot()
    payload = {
        "organizer_display_name": "Test",
        "title": "Run",
        "starts_at": "2026-07-28T18:30:00+00:00",
        "city": "Moscow",
        "area_label": None,
        "distance_m": None,
    }
    text = bot_mod._format_lobby_notification_message(payload)
    assert "Дистанция:" not in text


def test_format_lobby_notification_message_no_area():
    bot_mod = _reload_bot()
    payload = {
        "organizer_display_name": "Test",
        "title": "Run",
        "starts_at": "2026-07-28T18:30:00+00:00",
        "city": "Moscow",
        "area_label": "",
        "distance_m": 5000,
    }
    text = bot_mod._format_lobby_notification_message(payload)
    assert "Район:" not in text
    assert "5.0 км" in text


# --- Worker independence test ---


@pytest.mark.asyncio
async def test_lobby_batch_failure_does_not_break_calendar_batch(caplog):
    """If lobby notifications fail, calendar reminders should still be processed."""
    import logging
    bot_mod = _reload_bot()
    mock_bot = MagicMock()

    with patch("backend.reminders.recover_stale_processing", new_callable=AsyncMock), \
         patch("backend.reminders.fetch_due_reminders", new_callable=AsyncMock, return_value=[]) as calendar_batch, \
         patch("backend.reminders.verify_reminder_still_valid", new_callable=AsyncMock), \
         patch("backend.reminders.mark_sent", new_callable=AsyncMock), \
         patch("backend.reminders.mark_failed", new_callable=AsyncMock), \
         patch("bot.process_due_lobby_notifications_once", new_callable=AsyncMock,
               side_effect=RuntimeError("lobby DB crash")) as lobby_batch, \
         patch("bot.asyncio.sleep", new_callable=AsyncMock,
               side_effect=[None, asyncio.CancelledError]):
        with caplog.at_level(logging.ERROR, logger="bot"):
            await bot_mod.reminder_worker(type("MockApp", (), {"bot": mock_bot})())

    error_records = [r for r in caplog.records if "Lobby notification" in r.message]
    assert calendar_batch.await_count == 2
    assert lobby_batch.await_count == 2
    assert len(error_records) == 2
    assert "lobby_notification_tick" in error_records[0].message


# --- Idempotency tests ---


@pytest.mark.asyncio
async def test_create_lobby_event_idempotent():
    """Calling create_lobby_created_event twice with same lobby_id should be idempotent."""
    from backend.lobby_notifications import create_lobby_created_event
    from datetime import datetime, timezone
    from uuid import uuid4

    event_id = uuid4()
    conn = _FakeConn(fetchrow_return={"id": event_id})
    lobby_id = uuid4()

    with patch("backend.lobby_notifications.get_db_pool"):
        id1 = await create_lobby_created_event(
            conn, lobby_id=lobby_id, organizer_display_name="Test",
            title="Run", starts_at=datetime(2027, 1, 1, tzinfo=timezone.utc),
            city="Moscow", area_label=None, distance_m=None,
        )
        id2 = await create_lobby_created_event(
            conn, lobby_id=lobby_id, organizer_display_name="Test",
            title="Run", starts_at=datetime(2027, 1, 1, tzinfo=timezone.utc),
            city="Moscow", area_label=None, distance_m=None,
        )

    # Both calls return the same event_id (ON CONFLICT DO UPDATE)
    assert id1 == id2 == event_id


# --- Safety: log format tests ---


@pytest.mark.asyncio
async def test_lobby_notification_log_action_format(caplog):
    """Error logs should use action= format without PII."""
    import logging
    bot_mod = _reload_bot()
    mock_bot = MagicMock()
    from telegram.error import Forbidden
    mock_bot.send_message.side_effect = Forbidden("forbidden")
    delivery = _make_lobby_delivery()

    with patch("backend.lobby_notifications.recover_stale_lobby_processing", new_callable=AsyncMock), \
         patch("backend.lobby_notifications.fetch_pending_lobby_deliveries", new_callable=AsyncMock, return_value=[delivery]), \
         patch("backend.lobby_notifications.verify_lobby_delivery_valid", new_callable=AsyncMock, return_value=delivery), \
         patch("backend.lobby_notifications.mark_lobby_delivery_sent", new_callable=AsyncMock), \
         patch("backend.lobby_notifications.mark_lobby_delivery_skipped", new_callable=AsyncMock), \
         patch("backend.lobby_notifications.mark_lobby_delivery_failed", new_callable=AsyncMock):
        with caplog.at_level(logging.ERROR, logger="bot"):
            await bot_mod.process_due_lobby_notifications_once(mock_bot)

    error_records = [r for r in caplog.records if "lobby notification" in r.message]
    assert len(error_records) >= 1
    msg = error_records[0].message
    assert "action=send_lobby_notification" in msg
    assert "error_type=Forbidden" in msg
    # No telegram user ID in log
    assert "999999" not in msg


# --- Skip conditions ---


async def _capture_verify_sql():
    from backend.lobby_notifications import verify_lobby_delivery_valid
    from uuid import uuid4

    captured = []

    class CapturingConn(_FakeConn):
        async def fetchrow(self, sql, *args):
            captured.append(sql)
            return {
                "id": uuid4(), "event_id": uuid4(),
                "recipient_user_id": uuid4(), "status": "processing",
                "lobby_id": uuid4(), "payload": "{}",
                "telegram_user_id": 123456,
            }

    pool = _FakePool(CapturingConn())
    with patch("backend.lobby_notifications.get_db_pool", return_value=pool):
        await verify_lobby_delivery_valid(uuid4())
    return " ".join(captured[0].lower().split())


@pytest.mark.asyncio
async def test_verify_requires_processing_delivery():
    sql = await _capture_verify_sql()
    assert "d.status = 'processing'" in sql


@pytest.mark.asyncio
async def test_verify_requires_active_recipient():
    sql = await _capture_verify_sql()
    assert "recipient.is_active = true" in sql


@pytest.mark.asyncio
async def test_verify_requires_recipient_telegram_user_id():
    sql = await _capture_verify_sql()
    assert "recipient.telegram_user_id is not null" in sql
    assert "recipient.telegram_user_id" in sql.split("from", 1)[0]


@pytest.mark.asyncio
async def test_verify_requires_active_organizer():
    sql = await _capture_verify_sql()
    assert "organizer.is_active = true" in sql


@pytest.mark.asyncio
async def test_verify_requires_public_organizer():
    sql = await _capture_verify_sql()
    assert "organizer_profile.is_public = true" in sql


@pytest.mark.asyncio
async def test_skip_unsubscribed_user():
    """User who unsubscribed should get skipped."""
    sql = await _capture_verify_sql()
    assert "join public.follows f" in sql
    assert "f.follower_id = d.recipient_user_id" in sql
    assert "f.following_id = l.organizer_id" in sql


@pytest.mark.asyncio
async def test_skip_notifications_disabled_user():
    """User who disabled run_notifications_enabled should get skipped."""
    sql = await _capture_verify_sql()
    assert "f.run_notifications_enabled = true" in sql


@pytest.mark.asyncio
async def test_skip_cancelled_lobby():
    """Cancelled lobby should not be sent."""
    sql = await _capture_verify_sql()
    assert "l.status = 'open'" in sql


@pytest.mark.asyncio
async def test_skip_past_lobby():
    """Past lobby (starts_at <= now()) should not be sent."""
    sql = await _capture_verify_sql()
    assert "l.starts_at > now()" in sql
