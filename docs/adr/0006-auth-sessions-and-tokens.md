# ADR 0006: Authentication, sessions and API tokens

Status: proposed

**Decision.** Users authenticate through the Next.js BFF. The BFF stores an opaque, HttpOnly, Secure, SameSite=Lax session cookie mapped to a server-side session. For each API call it uses a short-lived (5 min) access token bound to user, session and active org; refresh tokens rotate on use and a reused token revokes the whole family. Passwords use Argon2id. MFA uses TOTP with hashed single-use recovery codes. Developer API keys are separate (hashed, scoped, expiring) and never accepted by the BFF.

**Consequences.** No bearer tokens in browser JavaScript. Revocation is immediate for sessions and within ≤ 5 minutes for already-issued access tokens.
