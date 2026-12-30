# ADR 0005: LiveKit for real-time media and telephony bridging

Status: proposed, **compatibility unvalidated**

**Decision.** A separate `services/media` process runs a LiveKit Agents (Python) worker per call session. Inbound and outbound PSTN calls bridge through LiveKit SIP trunks. The worker receives an immutable agent-version snapshot and a per-session token, performs ASR → turn policy → LLM or deterministic model → TTS, and writes turns, events and tool requests through the internal API only.

**Validation gates before live use.** (1) SIP interoperability between LiveKit and an approved Indian carrier (e.g. Exotel) on an approved test number; (2) Telugu and English ASR/TTS quality and latency measured on synthetic scripts; (3) provider terms and regulatory review. Official LiveKit documentation was not reachable from the build sandbox (HTTP 403), so APIs will be pinned to the versions resolved in CI and checked against the docs during review.

**Consequences.** Media never runs in short-lived handlers; the media process holds no tenant-wide credentials. Until gates pass, CI runs the worker against the LiveKit dev server with fake speech adapters.
