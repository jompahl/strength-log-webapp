# AthleteOS architecture

The Vite frontend reads and mutates user-owned Supabase tables through row-level security. Google credentials are exchanged for Supabase sessions. Backend routes verify the session before selecting its owner.

Oura and Withings credentials are encrypted in Supabase Vault through backend-only functions. Manual requests, daily Vercel cron and Withings webhooks use the same per-user/provider sync lease and persist provider records in Supabase.

Home Assistant calls /api/frame-weights with a dedicated bearer key. Only its SHA-256 hash, immutable owner, selected scopes and revocation state are stored. Frameo displays Home Assistant and receives no Athlete API credentials.

See HOME_ASSISTANT.md for API fields, units, retention and operational requirements. Legacy /api/sync returns 410. Google Sheets is no longer an application data source.
