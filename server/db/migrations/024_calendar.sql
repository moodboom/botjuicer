-- todo_when: the "when" of a todo (docs/design/calendar.md; lib/calendar.js). No row = a plain todo; kind 'task' = a todo with a day,
-- 'event' = a todo with a start and an end (start_min / end_min, minutes of the day) or all day on one or more days (both null,
-- end_date = the last day). Wall-clock values as written on paper; tz is the member's zone when it was set (kept for a later sync).
-- every / every_n / until = the repeat rule of an event (display only: ONE row, drawn on each day the rule gives, `date` = the first
-- day). A task has no time, no end day and no rule. A trashed todo is left out by the calendar's join; a deleted one takes its row.
CREATE TABLE todo_when (
  todo       INTEGER PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
  uid        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('task','event')),
  date       TEXT NOT NULL,
  end_date   TEXT,
  start_min  INTEGER CHECK (start_min IS NULL OR (start_min >= 0 AND start_min <= 1439)),
  end_min    INTEGER CHECK (end_min IS NULL OR (end_min >= 0 AND end_min <= 1439)),
  tz         TEXT NOT NULL DEFAULT 'UTC',
  every      TEXT CHECK (every IS NULL OR every IN ('day','weekday','week','month','year')),
  every_n    INTEGER NOT NULL DEFAULT 1 CHECK (every_n >= 1),
  until      TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (kind = 'event' OR (start_min IS NULL AND end_min IS NULL AND end_date IS NULL AND every IS NULL AND until IS NULL)),
  CHECK ((start_min IS NULL) = (end_min IS NULL)),
  CHECK (end_date IS NULL OR end_date >= date),
  CHECK (start_min IS NULL OR end_min > start_min),
  CHECK (start_min IS NULL OR end_date IS NULL OR end_date = date)
);
CREATE INDEX todo_when_uid_date ON todo_when (uid, date);
