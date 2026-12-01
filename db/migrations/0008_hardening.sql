-- 0008: P6 hardening. Route metrics, alerts and check results (ARC-40, ARC-42, NFR-24, ING-38).
-- Additive only (NFR-42): three new Core tables; nothing existing changes.

-- ── Route metrics: one row per route (or named event) per minute, summed across instances ─────────────────
-- Each instance keeps counts in memory and adds them here with one upsert at most every 10 seconds, after a
-- response (low write cost). `buckets` is a latency histogram whose upper bounds live in src/modules/core/metrics.ts.
-- Named events (realtime.publish, ratelimit.shared, intake.log) use the same row: count = attempts, errors = failures.
CREATE TABLE core_route_metric (
  route       text NOT NULL CHECK (char_length(route) <= 200),
  minute      timestamptz NOT NULL,
  count       int NOT NULL DEFAULT 0,
  errors      int NOT NULL DEFAULT 0,          -- 5xx answers, or failed events
  over_budget int NOT NULL DEFAULT 0,          -- requests above their statement budget (NFR-21, NFR-24)
  total_ms    double precision NOT NULL DEFAULT 0,
  buckets     int[] NOT NULL,
  PRIMARY KEY (route, minute)
);
CREATE INDEX core_route_metric_minute_idx ON core_route_metric (minute);

-- ── Alerts (ARC-42). At most one open row per key; the `core.alerts` job opens, refreshes and resolves them. ──
CREATE TABLE core_alert (
  id           uuid PRIMARY KEY,
  key          text NOT NULL CHECK (char_length(key) <= 300),
  kind         text NOT NULL,
  severity     text NOT NULL CHECK (severity IN ('warning','critical')),
  message      text NOT NULL CHECK (char_length(message) <= 500),
  details      jsonb NULL,
  opened_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  resolved_at  timestamptz NULL,
  notified_at  timestamptz NULL
);
CREATE UNIQUE INDEX core_alert_open_idx ON core_alert (key) WHERE resolved_at IS NULL;
CREATE INDEX core_alert_recent_idx ON core_alert (opened_at DESC);

-- ── Latest result of a named background check (fh.reconcile drift), read by the alert job. ────────────────────
CREATE TABLE core_check_result (
  name       text PRIMARY KEY CHECK (char_length(name) <= 100),
  ok         bool NOT NULL,
  details    jsonb NULL,
  checked_at timestamptz NOT NULL DEFAULT now()
);

-- Reached only by the server's own connection (setup.sql enables RLS on every table; do it here too).
ALTER TABLE core_route_metric ENABLE ROW LEVEL SECURITY;
ALTER TABLE core_alert ENABLE ROW LEVEL SECURITY;
ALTER TABLE core_check_result ENABLE ROW LEVEL SECURITY;
