-- Espera 2.0: per-room settings (model picks; orchestrate conductor setup).
ALTER TABLE conversations ADD COLUMN settings_json TEXT NOT NULL DEFAULT '{}';
