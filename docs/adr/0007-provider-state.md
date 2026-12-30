# ADR 0007: Explicit provider state with evidence

Status: proposed

**Decision.** Every provider connection has `state ∈ {simulated, unconfigured, configured_unverified, verified, revoked}` and an `evidence` record (time and request id of the last successful verification, never secrets). Live adapters refuse side effects unless `verified` and the workspace's live-calling gate is approved by an owner. Simulated adapters are labelled in every UI surface and API payload (`simulated: true`).

**Consequences.** The UI cannot show "connected" without evidence. Tests assert that live adapters are unreachable in simulated workspaces.
