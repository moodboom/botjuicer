# Sign in with Google / Apple, and two-step sign-in (BUILT 2026-11-27)

The request: sign-in via Google and Apple and optional two-step sign-in with an authenticator app, set up on the wizard's account page. Text is minimal and
plain. Node built-ins and the global `fetch` only (no new dependency). Code: `server/lib/{oauth,twostep,totp,qr,signin}.js`,
`server/pages/oauth.js`, `server/routes/account.js`, migration `016_sign_in.sql`; UI in `journal-app/dashboard/{welcome,app}.js` + the `.bp-2fa*` CSS.

## 1. What the operator must create

A provider is OFF (button hidden, routes absent) until every one of its variables is set. Set them in the deploy's env (`dev/app.env.example`).
The redirect URI is `<MAM_BASE_URL>/login/oauth/<provider>/callback` for each deploy that offers the button
(for example `https://example.com/login/oauth/google/callback`).

**Google** (Google Cloud console, one project)
1. APIs and Services > OAuth consent screen: user type External, app name and support email, scopes `openid`, `email`, `profile`; publish to Production (a
   Testing app only admits listed test users).
2. Credentials > Create credentials > OAuth client ID > Web application. Authorized redirect URI: `<MAM_BASE_URL>/login/oauth/google/callback`.
3. Env: `MAM_GOOGLE_CLIENT_ID` (the client id), `MAM_GOOGLE_CLIENT_SECRET`.

**Apple** (developer account)
1. Identifiers: an App ID with the Sign in with Apple capability, then a **Services ID** (this is the web client id). Edit it: enable Sign in with Apple,
   Configure: domain (`example.com`) and return URL `<MAM_BASE_URL>/login/oauth/apple/callback` (https only; Apple refuses localhost and http;
   follow its prompt if it asks to verify the domain).
2. Keys: a new key with Sign in with Apple enabled, tied to that App ID. Download the `.p8` (once). Its Key ID is shown on the key page.
3. Env: `MAM_APPLE_CLIENT_ID` (the Services ID, e.g. `com.example.web`), `MAM_APPLE_TEAM_ID` (membership page), `MAM_APPLE_KEY_ID`,
   `MAM_APPLE_PRIVATE_KEY` (the `.p8` text; in an env file put it on one line with a literal `\n` between lines).
4. A member who hides their email gets a private relay address (`...@privaterelay.appleid.com`). It is verified, so it signs in; mail to it only works
   once the sending domain is registered in the Apple developer account (our account mail is only the registration and reset mails).

Nothing of this can be tried without those accounts: see "Not verified" in the build report.

## 2. Flow (OpenID Connect, authorization code)

`GET /login/oauth/<provider>/start[?redirect_to=]` (only same-origin `redirect_to`, `safeRedirect`) creates `state` and `nonce` (24 random bytes hex) and, for
Google, a PKCE verifier (S256). They are stored in `oauth_states` keyed by the sha256 of an opaque id that goes to the browser in cookie **`mam_oauth`**.
Then 302 to Google (`scope openid email profile`) or Apple (`scope name email`, `response_mode=form_post`).

The return is `GET /login/oauth/google/callback` or `POST /login/oauth/apple/callback`. Apple's POST is cross-site: it carries no Lax cookie and no session csrf
token, so the protection is `state` + `mam_oauth` (hence SameSite=None on https for Apple). The handler: takes the row for the cookie and deletes it FIRST
(single use), checks provider, expiry and `state` (sha256 compare, constant time), exchanges the code at the token endpoint (Google with the client secret and
`code_verifier`; Apple with a client secret that is an ES256 JWT signed with the .p8, `ieee-p1363`, valid 5 minutes), then checks the `id_token`:
RS256 signature against the provider's JWKS (cached in memory an hour, refetched once on an unknown `kid`), `iss`, `aud`, `exp`, `nonce`, `sub`.
Every outbound call is `call()` in `lib/oauth.js` (10 s timeout; tests replace it with `setFetch`).

Any failure is a 303 to `/login/?oauth_error=<code>` and ONE fixed line ("Sign-in with Google did not work. Try again."); the provider's text and every token
stay out of pages, URLs and logs. Success goes to `completeSignIn` (section 4).

## 3. Accounts (table `identities`, UNIQUE(provider, subject), cascade with the user)

1. An identity exists: that member signs in (the email is not looked at again).
2. Else the provider vouches for the email (`email_verified`; Apple sends a string or a boolean) and a member has that address: link and sign in.
   **If that account was not yet verified**, someone may have pre-registered the address with a password of their own. Linking then verifies it, replaces
   its password hash with an unusable value, and deletes its sessions, pending signups and tokens, so a pre-registration can never ride the real owner's sign-in.
3. Else, with signups open: a new member made by the same `createUser` as signup (login from the address, tier and wizard state by default), already verified,
   with an unusable password (they set one later with "Forgot password"), plus the identity.
4. The provider does not vouch for the email, or sends none: refused with one plain line. Signups closed: "Sign-ups are closed." (existing and linked members still sign in).

Why verified-email linking and not "ask for the password": a provider that vouches for an address is the same proof as our verification mail, and asking for a
password would break accounts created through a provider (they have none). The one real risk, the pre-registration, is closed in rule 2.

### An address somebody else registered

Anybody can sign up with any address, so an UNVERIFIED account may be a stranger's. Nothing the stranger set or still holds may
survive the moment the owner proves the mailbox. The three proofs all go through `lib/auth.js` (`proveAddress`, `dropAccess`):

- **Password reset** (`resetPassword`, one transaction): the new hash; every session, every pending sign-up (`pending_signups`),
  every mailed link (`tokens`: verify and reset) and every sign-in waiting for a code (`twofa_pending`) of the account ends. When
  the account was unverified until then it is also emptied: any two-step set-up and recovery codes, and the display name somebody
  typed (it becomes the address's local part again). A reset signs nobody in.
- **Google / Apple** (rule 2 above): the same two calls, with an unusable password.
- **The mailed confirm link** (`verifyEmail`): every pending sign-up of the account ends. The browser that OPENS the link is the one
  that is signed in; the browser that signed up continues by itself only when it is the same one. In another browser the wizard's poll
  answers `none` and the page goes to `/login/`. The password and the name typed at sign-up stay (the link was mailed for exactly
  that sign-up). What that leaves open: a person who opens a confirm link for a sign-up they did not make is in an account whose
  password a stranger chose; mandatory two-step (set up by the person at the page, see below) and "forgot password" (which empties
  nothing more, the account is verified by then, but ends every session and sets their own password) are what stands against it.
- `/login/?action=pending` signs in only an account that was verified while its pending row still exists: today that is the operator's
  `cli.js verify`.
- **A confirm link never switches accounts**: opened in a browser where another member is signed in, the address is confirmed
  and the page says "That email address is confirmed. You are still signed in as <their address>".
- **The admin role of `MAM_ADMIN_EMAILS`** is given when the address is proven (the link, a reset, Google / Apple), not at sign-up.
- **Two-step going on is a privilege change**: `account/2fa/confirm` and `account/2fa/replace/confirm` end every OTHER session of the
  member, their pending sign-ups and any sign-in waiting for a code. The unconfirmed set-up secret comes back (a reload keeps the
  QR) only to the session that started the set-up (`users.totp_setup_sid`, sha256, migration 032); another session of the account
  starts a new secret, which replaces the first.

## 4. Two-step sign-in (TOTP, optional)

RFC 6238: SHA-1, 6 digits, 30 s step; the current step and one either side are accepted; `users.totp_last_step` rejects a code at or before the last accepted
one (replay; the UPDATE is the lock). The secret is 20 random bytes, base32 for the app, **sealed** in `users.totp_secret` (`lib/seal.js`). Turning it on needs a
confirmed code; then ten recovery codes (10 characters from an alphabet without 0 O 1 I L, shown `XXXXX-XXXXX`) are shown ONCE and kept only as sha256 in
`recovery_codes` (single use).

Every first factor ends in `lib/signin.js completeSignIn`: password, Google, Apple, the email verify link, and the wizard's pending hand-over
(`/login/?action=pending` answers `{state:'twostep'}` and the page goes to the code page). If the member has two-step on, no session is made: a row in
`twofa_pending` (sha256 of an opaque id, user, validated `redirect_to`, 5 minutes) and cookie **`mam_2fa`** are created and the browser is sent (303) to
`/login/?action=2fa`: "Enter the 6-digit code from your authenticator app", with a quiet "Use a recovery code". `POST /login/ action=2fa` (normal `mam_auth`
token and honeypot) checks the code or a recovery code, then creates the session exactly as the login handler does and deletes the row and cookie. A password
reset signs nobody in, so the next sign-in still asks for the code.

Throttle: 5 wrong codes per 15 minutes per member (`throttle` key `2fa:<uid>`, shared by the sign-in step and the set-up routes). At the fifth the challenge
row is deleted and the member starts over, and the member stays locked until the window passes (so restarting does not reset the count). A per-IP cap
(60 per 10 minutes) covers the code page itself.

Set-up API (api gate, session + CSRF): `GET account/security` (`twoStep`, `twoStepMethod`: `'totp'` when on, else null), `POST account/2fa/start`
(`secret`, `uri`, `qr`), `POST account/2fa/confirm {code}`, `POST account/2fa/replace {code, method?}`, `POST account/2fa/replace/confirm {code}`,
`POST account/2fa/off {code}` (an app code or a recovery code; 403 where two-step is mandatory; NO button in the page: it is for non-mandatory
deploys and scripts, and the admin CLI below is the way off everywhere). The QR is `lib/qr.js`, our own encoder (byte mode, level M, versions 1 to 10, so up to 213
bytes; the otpauth URI is about 130 bytes, version 7 to 8; all eight masks scored, the best chosen). The base32 secret is ALWAYS shown as text too.

**Recovery codes stay ("Forgot password" cannot replace them):** a password reset must NEVER get
anybody past two-step (an email link that did would make the account one-factor for whoever holds the mailbox, and a workspace holds the member's
Claude login and repos); so the lost-phone paths are a recovery code (self-service) or the admin command below, and without codes every lost phone
is a support mail. `account/2fa/start` returns the SAME secret while the set-up is unconfirmed: a fresh one per page draw left the phone with a
dead entry after a reload (and two identical entries in the authenticator app).

**Set up again (a new phone or app; replaces the page's old "Turn off"):** Settings, SIGN-IN shows "Two-step sign-in: On,
authenticator app" and "Set up again" (only "Set up" when off; no method chooser while there is one method). `account/2fa/replace` needs two-step on
(409 `bp_2fa_off`), `method` absent or `'totp'` (else 400 `bp_2fa_method`: the hook for later methods), and proof on EVERY call: a current app code or
an unused recovery code through `verifyCode` (422 / 429 like the rest, counted by the same throttle; a recovery code used as proof is spent). It puts a
NEW sealed secret in `users.totp_pending_secret` + `totp_pending_at` (migration 027) and returns `{secret, uri, qr}`; within 15 minutes the SAME pending
secret comes back (a reload must not strand the phone), after that a fresh one. The active secret, its last step and the recovery codes are untouched,
so the old app keeps signing in and an abandoned replacement locks nobody out; the pending secret is never read by sign-in or `verifyCode`.
`account/2fa/replace/confirm {code}` takes a 6-digit code from the NEW app only (never a recovery code, never the old app); in one transaction the
pending secret becomes `totp_secret`, `totp_last_step` = the accepted step (no replay), `totp_confirmed_at` = now, the pending columns go NULL and ten
NEW recovery codes replace the old ones (shown once). 409 `bp_2fa_none` when nothing is pending or it is older than 15 minutes. `disable` (CLI / off)
also clears a pending replacement. The page (`welcome.js twoStep` mode `'replace'`): the proof line and Continue, then the set-up's scan-and-confirm
screen with "Scan this with the new app. Your current app keeps working until you confirm." above it, then the recovery codes (only Done closes).

**Lost phone and recovery codes:** an admin runs `node server/cli.js 2fa off <email>` (in compose: `docker compose exec app node server/cli.js 2fa off <email>`);
it clears the secret and the recovery codes and prints one line. The member signs in with their password or provider and may set it up again.

## 5. Cookies

| cookie | value | attributes |
|---|---|---|
| `mam_oauth` | 32 random bytes hex (sha256 stored) | HttpOnly, path `/login/oauth`, 10 min, Secure on https, SameSite=Lax (**None** for Apple on https) |
| `mam_2fa` | 32 random bytes hex (sha256 stored) | HttpOnly, path `/login`, 5 min, Secure on https, SameSite=Lax |

## 6. UI

Login page and the wizard's account part a: "Continue with Google" / "Continue with Apple" (plain links, only when configured) above the email form with a thin
"or" (their look is fixed by the providers: "The buttons" below). Settings, SIGN-IN: the linked providers (read-only) and "Two-step sign-in: Off" / "On, authenticator app" with Set up / Set up again (a small modal; no Turn off). The wizard's account page has
a fourth part after Connect Claude: "Two-step sign-in (optional)" with the same set-up inline and Skip. The set-up UI is one component,
`BPWelcome.twoStep` in `journal-app/dashboard/welcome.js`, mounted in both places.

### The buttons

Read on 2026-12-23: Google, [Sign in with Google branding guidelines](https://developers.google.com/identity/branding-guidelines); Apple,
[HIG: Sign in with Apple](https://developer.apple.com/design/human-interface-guidelines/sign-in-with-apple),
[the web button](https://developer.apple.com/documentation/signinwithapple/displaying-sign-in-with-apple-buttons-on-the-web) and the logo files of
[Apple Design Resources](https://developer.apple.com/design/resources/). Code: `providerButtons` + `OA_STYLE` in `server/pages/authForm.js`, the marks in
`server/pages/oauthMarks.js` (written by `dev/signin-marks.py` from the two providers' own downloads, never by hand), test in `test/pages/oauth.test.js`.

| | Google | Apple |
|---|---|---|
| Button | the "Light" custom button: fill `#FFFFFF`, 1px inside stroke `#747775` | the "white" button; on a light theme "white with outline" (1px black), on a dark theme no outline |
| Title | "Continue with Google", `#1F1F1F`, Google Sans Medium 14/20 (the pages load no font: Roboto, then Arial, where Google Sans is not installed) | "Continue with Apple", black, the system font, 17px = 43% of the height |
| Mark | the colour "G" of Google's own button file, 20px, never one flat colour | Apple's logo file for a button with text (31 x 44, its padding kept), as high as the button, black |
| Spacing | 12px before the "G", 10px after it, at least 12px after the title | the logo file's own padding; title to the edge at least 8% of the width; 4px (1/10 of the height) clear around the button |
| Size | 40px high, the form's width (at least 140px), corners 4px | the same |

Both are white in every theme on purpose: Google asks that its button weighs as much as any other provider's, Apple that its button is white on a dark
page and black or outlined white on a light one. So nothing of the page's theme (`--panel`, `--accent`, the page font) may style them, and the wizard has
no size override. Known limits: the two titles differ in size (14px and 17px) because each provider fixes its own proportion; the current "G" artwork is a
gradient drawn with an HTML conic gradient inside the SVG (Google's own file), seen in Chromium only.

## 7. Tests

`test/lib/qr.test.js` (known answers; RS from its definition; a decoder written in the test reads every version back), `test/lib/totp.test.js` (RFC 4226 / 6238 /
4648 vectors, window, replay, throttle, recovery), `test/lib/oauth.test.js` and `test/pages/oauth*.test.js` (a fake provider, `test/oauth-fake.js`, with locally
generated RSA and EC keys), `test/pages/twostep-login.test.js`, `test/routes/account.test.js`, `test/cli.test.js`.
