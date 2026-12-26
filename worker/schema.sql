CREATE TABLE IF NOT EXISTS markers (date TEXT, type TEXT, PRIMARY KEY (date, type)) WITHOUT ROWID;
-- kind 'oo' uses date, kind 'rec' uses day. time is 'HH:MM' or NULL.
-- set_at: Madrid time of the last schedule change, so past times don't fire on save.
CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, kind TEXT NOT NULL, date TEXT, day INTEGER, time TEXT, text TEXT NOT NULL, created_at TEXT, set_at TEXT NOT NULL);
-- date is '' for one-off events, the instance date for recurring ones
CREATE TABLE IF NOT EXISTS done (event_id TEXT, date TEXT, PRIMARY KEY (event_id, date)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS snoozes (event_id TEXT, date TEXT, due INTEGER NOT NULL, PRIMARY KEY (event_id, date)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS subscriptions (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, acks INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
-- Delivery log. next_at: when to resend if the phone has not confirmed; NULL = stop
CREATE TABLE IF NOT EXISTS pushes (key TEXT PRIMARY KEY, event_id TEXT, payload TEXT NOT NULL, sent_at INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 1, next_at INTEGER, expires_at INTEGER NOT NULL, received_at INTEGER) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS sent (key TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID;
