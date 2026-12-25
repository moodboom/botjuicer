-- A move gives way to the member (lib/move.js; docs/design/autoscale.md "A member who returns during a move"). Additive: the image of
-- before this migration neither reads nor writes these columns.
--   wanted   1 = a start (or a provision, or a removal) of this member's workspace had to wait on this move's lock (the gate of
--            lib/runtime/docker.js writes it, only on a row in state `copying`): the mover ends the move as `refused` and the start
--            goes through on the host the member lives on
--   why      a word for the reason a move did not happen, for the rule that picks who moves: '' | 'wanted' | 'unreadable' (the home
--            holds an entry its owner cannot read: it cannot be copied until that changes, so the rule does not pick the member again)
ALTER TABLE member_moves ADD COLUMN wanted INTEGER NOT NULL DEFAULT 0;
ALTER TABLE member_moves ADD COLUMN why TEXT NOT NULL DEFAULT '';
