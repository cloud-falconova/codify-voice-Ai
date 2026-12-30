# ADR 0006: Authentication, sessions and API tokens

Status: accepted (implemented in Phase 2)

**Decision.** Users authenticate through the Next.js BFF. The BFF stores an opaque, HttpOnly, Secure, SameSite=Lax session cookie mapped to a server-side session. For each API call it uses a short-lived (5 min) access token bound to user, session and active org; refresh tokens rotate on use and a reused token revokes the whole family. Passwords use Argon2id. MFA uses TOTP with hashed single-use recovery codes. Developer API keys are separate (hashed, scoped, expiring) and never accepted by the BFF.

**Consequences.** No bearer tokens in browser JavaScript. Revocation is immediate for sessions and within ≤ 5 minutes for already-issued access tokens.

**Implementation notes (Phase 2).**
- "Server-side session" is the API's `auth_sessions` row; the cookie is an AES-256-GCM sealed
  record holding the refresh token and the current access token, readable only by the BFF.
- Accounts are created only after email activation; activation also asks for the signup password.
- Refresh reuse after a 30-second grace window revokes the session; inside the window the same
  successor is returned (sealed copy kept only for the window).
- Enabling MFA revokes all other sessions, and every request checks the session's level.
- Rate limits: per trusted client address (IPv6 /64), per account and address, per account, and a
  daily cap on wrong second-factor codes; Redis outages fail closed (503).
