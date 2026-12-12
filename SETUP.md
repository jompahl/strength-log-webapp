# AthleteOS setup

The active backend uses Supabase Auth, Postgres and Vault, with Vercel functions. Google is used only for sign-in. No Google Sheets service-account access is required.

Read HOME_ASSISTANT.md for database migrations, daily sync, reader-key permissions, reconnecting providers and Home Assistant configuration.

Run npm install, npm run dev, node --test and npm run build locally. Server credentials belong in .env.local or Vercel environment variables. SUPABASE_SECRET_KEY must never have a VITE_ prefix.

Apply schema changes before deploying. Existing provider connections must be migrated to Vault or reconnected before removing the old integration deployment.
