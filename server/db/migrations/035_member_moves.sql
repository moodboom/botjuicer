-- Moving a member's home from one workspace host to another (lib/move.js; docs/design/autoscale.md "Moving a member"). One row per move.
-- Additive: the image of before this migration neither reads nor writes it. No reference to users: a row is the record of where a copy
-- of a home lies, and must outlive the account until that copy is removed.
--   state       copying (THE LOCK: while such a row's `beat` is fresh, no start of this member's workspace goes through) | done | failed |
--               refused (it was not begun: the workspace ran, a home without a record) | back (the move was undone)
--   beat        the mover's heartbeat (epoch s): a `copying` row whose beat is old belongs to a mover that died and locks nothing
--   by          cli | admin | rebalance | back
--   dirty       1 = bytes were written into the target home (a failed move must remove it)
--   keep_host   the host a copy of the home that is NOT the member's own still lies on (0 = none): the source of a finished move (kept
--               for an undo), the target of an undone move, or the half-made target of a failed one; keep_until = remove it from then on
--   entries, files, bytes, tree, data   the verification line both homes agreed on (lib/runtime/copy.js); stream_bytes = the size of the tar
CREATE TABLE member_moves (
  id           INTEGER PRIMARY KEY,
  user_id      INTEGER NOT NULL,
  from_host    INTEGER NOT NULL,
  to_host      INTEGER NOT NULL,
  by           TEXT NOT NULL DEFAULT 'cli',
  state        TEXT NOT NULL DEFAULT 'copying',
  started_at   INTEGER NOT NULL DEFAULT 0,
  beat         INTEGER NOT NULL DEFAULT 0,
  done_at      INTEGER NOT NULL DEFAULT 0,
  dirty        INTEGER NOT NULL DEFAULT 0,
  entries      INTEGER NOT NULL DEFAULT 0,
  files        INTEGER NOT NULL DEFAULT 0,
  bytes        INTEGER NOT NULL DEFAULT 0,
  stream_bytes INTEGER NOT NULL DEFAULT 0,
  tree         TEXT NOT NULL DEFAULT '',
  data         TEXT NOT NULL DEFAULT '',
  keep_host    INTEGER NOT NULL DEFAULT 0,
  keep_until   INTEGER NOT NULL DEFAULT 0,
  note         TEXT NOT NULL DEFAULT ''
);
CREATE INDEX member_moves_user ON member_moves (user_id);
CREATE INDEX member_moves_state ON member_moves (state);

-- The rebalance rule's input: when a start was last refused for room ON this host (the memory gate, lib/runtime/docker.js admit).
ALTER TABLE hosts ADD COLUMN refused_at INTEGER NOT NULL DEFAULT 0;

-- Counted per day (lib/capacity.js): moves that finished, moves that failed, and how many of the finished ones the rebalance rule made.
ALTER TABLE capacity_days ADD COLUMN moves INTEGER NOT NULL DEFAULT 0;
ALTER TABLE capacity_days ADD COLUMN moves_failed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE capacity_days ADD COLUMN rebalanced INTEGER NOT NULL DEFAULT 0;
