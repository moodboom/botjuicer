-- connect_codes: the short alias a member types on another PC (docs/design/connect-computer.md). short_hash = sha256 of the 6 chars (lowercase);
-- long_code = the full code masked with the short one (hex), kept only for the row's 15 minutes so the public /c page can hand it back.
ALTER TABLE connect_codes ADD COLUMN short_hash TEXT;
ALTER TABLE connect_codes ADD COLUMN long_code TEXT;
CREATE INDEX connect_codes_short ON connect_codes(short_hash);
