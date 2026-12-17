-- Apply only to a dedicated D1 database on verified Workers Free.
-- One aggregate row per JST day/source/event, no event-level records.
CREATE TABLE IF NOT EXISTS jd_daily (
  day TEXT NOT NULL CHECK (length(day)=10),
  source TEXT NOT NULL CHECK (source IN ('x','other','unknown')),
  event TEXT NOT NULL CHECK (event IN ('access','outbound_open')),
  n INTEGER NOT NULL CHECK (n>=0),
  PRIMARY KEY (day,source,event)
) WITHOUT ROWID;
-- Owner-only D1 console/API; never expose this table via public frontend.
-- SELECT day, source, event, n FROM jd_daily ORDER BY day DESC, source, event;
