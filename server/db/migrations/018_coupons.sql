-- Two tables reserved for a site's own module (docs/modules.md): access codes with a number of uses and an end date, and who used
-- which. Core reads neither. The file is part of the core list because databases that applied it record it by this name.
CREATE TABLE coupons (
  code        TEXT PRIMARY KEY,
  max_uses    INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  note        TEXT,
  created_at  INTEGER NOT NULL,
  revoked_at  INTEGER
);
-- one redemption per member (UNIQUE user_id); a member who redeems another code replaces the earlier row
CREATE TABLE coupon_uses (
  code         TEXT NOT NULL,
  user_id      INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  redeemed_at  INTEGER NOT NULL
);
CREATE INDEX coupon_uses_code ON coupon_uses (code);
