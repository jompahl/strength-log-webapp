# Shared Athlete data

## Deployment

1. Apply supabase/server-openrouter.sql, then supabase/home-assistant.sql.
2. Keep SUPABASE_SECRET_KEY, provider client secrets and OAuth state signing keys in Vercel server environment variables. Set CRON_SECRET to a long random secret.
3. Reconnect Withings and Oura in Account. Previous Sheets tokens are not copied automatically. Existing Supabase history is retained. The source spreadsheet is not modified or deleted.
4. Deploy. Vercel runs /api/health-sync daily at 06:15 UTC. Withings notifications also update weights independently of the app. Retain the registered Withings webhook URL and secret.
5. In Account select Weight history and optionally Oura activity, then create a Home Assistant key. Copy the once-only key into HA secrets. Revoke individual keys in Account.

The legacy /api/sync endpoint returns 410. Google OAuth remains the login provider. Google Sheets service-account variables are no longer used and can be removed from Vercel after deployment verification.

## Home Assistant

In secrets.yaml (never in the Frameo URL):

```yaml
athlete_read_authorization: "Bearer athlete_REPLACE_WITH_YOUR_GENERATED_KEY"
```

In configuration.yaml:

```yaml
rest:
  - resource: "https://strength-log-webapp.vercel.app/api/frame-weights?days=90"
    headers:
      Authorization: !secret athlete_read_authorization
    scan_interval: 3600
    sensor:
      - name: Athlete weight
        unique_id: athlete_weight
        unit_of_measurement: kg
        device_class: weight
        value_template: >-
          {% set rows = value_json.get('weights', {}).get('records', []) %}
          {{ rows[-1].kg if rows else none }}
        json_attributes:
          - weights
          - oura_activity
          - generated_at
          - timezone
```

Restart HA after validating configuration. Add sensor.athlete_weight to the Vikt dashboard view. Its weights attribute contains history for a graph card. HA Recorder begins recording sensor states after setup and does not backfill the historical records automatically.

Frameo displays HA only. Never put the Athlete key, provider credentials or a Supabase server key in a URL or dashboard JavaScript.

## Read API v1

GET /api/frame-weights?days=90, days integer 1–366. Only Authorization: Bearer athlete_… is accepted. Additional query parameters are rejected. Revoked or invalid keys return 401. Data errors return 503 without private diagnostics.

Responses contain only explicitly selected datasets, scoped by the key's immutable owner. Dates are provider-local YYYY-MM-DD. Timestamps are ISO 8601 UTC. timezone is Europe/Stockholm for reader keys. measured_at preserves the absolute Withings measurement timestamp, or null for historical imports. Missing values are null, never converted to zero. Empty records mean no matching measurements. freshness describes successful provider synchronization, not the age of the last measurement. sync_error is independent of freshness.

weights.records fields: date, kg, source, measured_at. Daily Withings rows retain the latest measurement for each date, matching Athlete's existing daily model.

oura_activity.records fields: date, total_burn and active_cal (kcal), steps (count), activity_score (0–100), synced_at. Sleep and readiness are not fetched in this version. All Oura data stays outside AI prompts.

Each dataset has units, freshness (missing/fresh/stale at 48 hours), last_successful_sync_at, last_attempt_at, sync_error and records.

POST requires the normal verified Athlete Supabase session. action=create requires explicit scopes; action=list returns metadata only; action=revoke requires the key ID and always constrains it to the signed-in owner.

## Operations and limits

Oura requires active membership for Gen3 and later API access. Data must reach Oura's cloud before it can be fetched. This does not require opening Athlete, but sleep/readiness and some ring data require syncing with the Oura mobile app.

Daily cron fetches a three-day activity overlap and a seven-day weight overlap. Failed syncs retain previous records and successful-sync timestamps. Cron, webhook and manual sync use an expiring per-user/provider database lease to serialize refreshes. Provider HTTP requests time out after ten seconds. Cron processes connections sequentially within a 60-second function limit; larger deployments need a persistent job queue before scaling.

The free Supabase plan can pause projects and enforce traffic limits. This integration cannot guarantee uninterrupted free-tier availability. Monitor the existing quota warning.

## Verification before production

Test two distinct accounts and reader keys, scoped datasets, revocation, provider refresh, webhook delivery, failed provider calls and missing/zero values. Existing unit tests cover token parsing and freshness, but live provider verification requires reconnecting real accounts.
