-- One row per ticket (factory performance). The key is the ticket, so a newer version replaces it. escalations and failures are JSON lists.
CREATE TABLE IF NOT EXISTS ticket_records (ticket TEXT PRIMARY KEY, title TEXT, url TEXT, project TEXT, repo TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL, completed_at TEXT, origin TEXT, source TEXT, delivery TEXT, manual INTEGER NOT NULL DEFAULT 0, agent_ready_at TEXT, lead_time_seconds INTEGER, fix_rounds INTEGER NOT NULL DEFAULT 0, limit_hit INTEGER NOT NULL DEFAULT 0, escalations TEXT NOT NULL DEFAULT '[]', failures TEXT NOT NULL DEFAULT '[]', updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ticket_records_created ON ticket_records (created_at);
CREATE INDEX IF NOT EXISTS ticket_records_completed ON ticket_records (completed_at);
