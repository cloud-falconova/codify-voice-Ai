-- Illustrative internal rates for the simulator. NOT a live price promise: no vendor
-- contract, per-minute provider cost, GST treatment or support cost has been verified.
INSERT INTO rate_versions (id, label, is_illustrative, inbound_paise_per_min, outbound_paise_per_min,
  billing_increment_sec, unanswered_paise, rehearsal_turn_paise, effective_from)
VALUES ('rate-illustrative-v1', 'Illustrative v1 (simulation only)', 1, 150, 180, 1, 0, 15, '2025-01-01T00:00:00.000Z');

INSERT INTO voice_profiles (id, label, locale, provider, is_simulated) VALUES
  ('sim-te-f1', 'Simulated voice · Telugu · Female 1 (no audio)', 'te-IN', 'simulated', 1),
  ('sim-en-f1', 'Simulated voice · Indian English · Female 1 (no audio)', 'en-IN', 'simulated', 1),
  ('sim-en-m1', 'Simulated voice · Indian English · Male 1 (no audio)', 'en-IN', 'simulated', 1);
