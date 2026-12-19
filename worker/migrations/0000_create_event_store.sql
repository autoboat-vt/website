-- Event rows: one row per Discord guild scheduled event id.
-- Text columns hold the exact CalendarEvent string values; *_ms columns exist for
-- ordering/indexing and are derived from the text values.
CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    start_time TEXT NOT NULL,
    start_ms INTEGER NOT NULL,
    end_time TEXT,
    status TEXT NOT NULL CHECK (status IN ('scheduled', 'active', 'completed', 'canceled')),
    location TEXT,
    user_count INTEGER,
    is_recurring INTEGER NOT NULL CHECK (is_recurring IN (0, 1)),
    image TEXT,
    recurrence_rule TEXT,
    series_start TEXT,
    cancelled_dates TEXT NOT NULL DEFAULT '[]',
    stop_on TEXT,
    channel_id TEXT,
    audience TEXT NOT NULL CHECK (audience IN ('public', 'officer')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_start_ms ON events (start_ms);
CREATE INDEX IF NOT EXISTS idx_events_audience ON events (audience);

-- Singleton row (id = 1) holding store-level state.
CREATE TABLE IF NOT EXISTS store_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    seeded INTEGER NOT NULL DEFAULT 0 CHECK (seeded IN (0, 1)),
    seeded_at INTEGER,
    fetched_at INTEGER,
    audit_watermark TEXT,
    last_reconcile INTEGER,
    last_error TEXT,
    updated_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO store_state (id, seeded, updated_at) VALUES (1, 0, 0);

-- Upcoming events absent from Discord on the last read, awaiting a confirming read.
CREATE TABLE IF NOT EXISTS pending_vanished (
    event_id TEXT PRIMARY KEY,
    missing_since INTEGER NOT NULL
);
