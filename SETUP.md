# Strength Log — multi-user setup guide

This turns the tracker into a real web app your friends just **sign in** to.
No Apps Script, no URL pasting for them — they click "Continue with Google" and go.

You set this up **once**. Friends do nothing but sign in.

---

## Local development

Install dependencies once:

```bash
npm install
```

Run the app locally:

```bash
npm run dev
```

This runs a local dev server at `http://localhost:3000` with both the frontend
and the `/api/*` functions. To sync to the real Sheet locally, create
`.env.local` with the same values you use in Vercel:

```bash
cp .env.example .env.local
```

Then fill in:

- `GOOGLE_CLIENT_ID`
- `GOOGLE_SA_EMAIL`
- `GOOGLE_SA_KEY`
- `SHEET_ID`
- `SESSION_SECRET` for seven-day login sessions (recommended; generate with `openssl rand -hex 32`)
- `ANTHROPIC_API_KEY` if you also want local AI/photo parsing
- `OURA_CLIENT_ID`, `OURA_CLIENT_SECRET`, `OURA_REDIRECT_URI`, and
  `OURA_TOKEN_ENCRYPTION_KEY` if you want Oura calorie sync
- `WITHINGS_CLIENT_ID`, `WITHINGS_CLIENT_SECRET`, `WITHINGS_REDIRECT_URI`,
  `WITHINGS_TOKEN_ENCRYPTION_KEY`, `WITHINGS_WEBHOOK_URI`, and
  `WITHINGS_WEBHOOK_SECRET` if you want automatic Withings weight sync

In Google Cloud Console, your OAuth client must include this authorized
JavaScript origin:

```text
http://localhost:3000
```

If `/api/config` is unavailable, the sign-in screen falls back to **Continue
locally** so you can still work on UI without Google sync or AI calls.

Build the production bundle:

```bash
npm run build
```

The frontend now uses Vite. The serverless functions still live in `api/`, and
Vercel can deploy them alongside the built frontend.

---

## How it works (the short version)

- The app is hosted on **Vercel** (free) at a URL you share.
- Friends sign in with Google — this only shares their **name + email** (a clean,
  non-scary consent screen, because the app never touches *their* Google Drive).
- All data is saved to **one Google Sheet that you own**, one row per user, via a
  **service account** (a robot Google identity that writes on your behalf).
- Because friends never grant Drive access, nobody sees an "unverified app" warning.

You will hold everyone's data in your Sheet. Tell your friends that — it's the tradeoff
for zero-setup on their side.

---

## Part A — Google Cloud project (≈10 min, one time)

1. Go to https://console.cloud.google.com and sign in.
2. Top bar ▸ project dropdown ▸ **New Project**. Name it e.g. "Strength Log". Create, then select it.
3. **Enable the Sheets API:** search bar ▸ "Google Sheets API" ▸ **Enable**.

### A1 — Create the service account (writes to your Sheet)
4. Left menu ▸ **APIs & Services ▸ Credentials**.
5. **Create credentials ▸ Service account**. Name it "sheet-writer". Create and continue, then Done.
6. Click the new service account ▸ **Keys** tab ▸ **Add key ▸ Create new key ▸ JSON**.
   A `.json` file downloads. Open it — you'll need two values from it shortly:
   - `client_email`  (looks like `sheet-writer@yourproject.iam.gserviceaccount.com`)
   - `private_key`   (a long block starting with `-----BEGIN PRIVATE KEY-----`)

### A2 — Create the OAuth client (lets friends sign in)
7. **APIs & Services ▸ OAuth consent screen.**
   - User type: **External** ▸ Create.
   - App name, your email for support + developer contact. Save and continue.
   - **Scopes:** you don't need to add any — basic profile/email are included by default. Continue.
   - **Test users:** add your own email (and friends' emails while unverified, if you
     stay in "Testing"). Or click **Publish app** to allow anyone — since we only use
     name/email, this stays in the safe, no-verification lane. Publishing is fine here.
8. **Credentials ▸ Create credentials ▸ OAuth client ID.**
   - Application type: **Web application.**
   - **Authorized JavaScript origins:** add your Vercel URL once you have it
     (e.g. `https://strength-log.vercel.app`). You can add `http://localhost:3000` too for testing.
   - Create. Copy the **Client ID** (ends in `.apps.googleusercontent.com`).

---

## Part B — The central Sheet (2 min)

1. Create a new Sheet at https://sheets.new. Name it e.g. "Strength Log Data".
2. From its URL, copy the **Sheet ID** — the long string between `/d/` and `/edit`:
   `https://docs.google.com/spreadsheets/d/`**`THIS_PART`**`/edit`
3. Click **Share** ▸ paste the service account's `client_email` (from step A6) ▸
   give it **Editor** ▸ Send. (This is what lets the robot write to your Sheet.)

---

## Part C — Deploy to Vercel (≈10 min)

1. Make a free account at https://vercel.com (sign in with GitHub is easiest).
2. Put this project folder in a GitHub repo (or use the Vercel CLI / drag-and-drop deploy).
3. In Vercel, **Import** the project. Before deploying, open **Environment Variables**
   and add these five:

   | Name | Value |
   |---|---|
   | `GOOGLE_CLIENT_ID` | the OAuth client ID from A8 |
   | `GOOGLE_SA_EMAIL`  | the service account `client_email` from A6 |
   | `GOOGLE_SA_KEY`    | the full `private_key` from A6 (paste the whole thing, including the BEGIN/END lines) |
   | `SHEET_ID`         | the Sheet ID from B2 |
   | `SESSION_SECRET`   | a private random value, for example from `openssl rand -hex 32` |

   Note on `GOOGLE_SA_KEY`: paste it exactly as it appears in the JSON. If Vercel mangles
   the line breaks, the code already converts `\n` back to real newlines, so either form works.

   `SESSION_SECRET` signs the app's HttpOnly login cookie. Keep it stable across
   deployments; changing it signs everyone out. If omitted, the app derives a separate
   signing key from `GOOGLE_SA_KEY`, but a dedicated value is recommended.

4. **Deploy.** You'll get a URL like `https://strength-log.vercel.app`.
5. Go back to **Part A8** and make sure that exact URL is in **Authorized JavaScript origins**
   for your OAuth client. (If you added it as a guess earlier, confirm it matches.)

That's it. Open the URL, click **Continue with Google**, and you're in. Share the URL
with friends — they just sign in.

---

## Part D — Oura calorie sync (optional)

1. Create an OAuth application in the Oura developer portal at
   `https://developer.ouraring.com`.
2. Add this exact redirect URI to the Oura application:

   ```text
   https://YOUR-VERCEL-DOMAIN/api/oura
   ```

3. Add these environment variables in Vercel:

   | Name | Value |
   |---|---|
   | `OURA_CLIENT_ID` | the Oura application's client ID |
   | `OURA_CLIENT_SECRET` | the Oura application's client secret |
   | `OURA_REDIRECT_URI` | the exact `/api/oura` URL registered above |
   | `OURA_TOKEN_ENCRYPTION_KEY` | a private random secret, for example from `openssl rand -hex 32` |

4. Redeploy the app. Users can then open **Account** and turn on **Sync to Oura**.

The app requests only Oura's `daily` scope. Tokens are encrypted server-side and
stored in a hidden `OuraAuth` tab. Oura Total Burn replaces the app's estimated
daily output on synced dates, so workout calories are not counted twice.

---

## Part E — Withings weight sync (optional)

1. Create a Public API application in the
   [Withings Developer Dashboard](https://developer.withings.com/dashboard/).
2. Register this exact OAuth callback URL:

   ```text
   https://YOUR-VERCEL-DOMAIN/api/withings
   ```

3. Add these environment variables in Vercel:

   | Name | Value |
   |---|---|
   | `WITHINGS_CLIENT_ID` | the Withings application's client ID |
   | `WITHINGS_CLIENT_SECRET` | the Withings application's client secret |
   | `WITHINGS_REDIRECT_URI` | the exact `/api/withings` callback registered above |
   | `WITHINGS_TOKEN_ENCRYPTION_KEY` | a private random secret, for example from `openssl rand -hex 32` |
   | `WITHINGS_WEBHOOK_URI` | `https://YOUR-VERCEL-DOMAIN/api/withings-webhook` |
   | `WITHINGS_WEBHOOK_SECRET` | another private random secret |

4. Redeploy. Users can open **Account** and enable **Sync weight from Withings**.

The app requests only `user.metrics`, imports up to one year of weight history,
and subscribes each connected user to Withings weight notifications (`appli=1`).
OAuth tokens are encrypted in a hidden `WithingsAuth` tab. The webhook URL is
protected by `WITHINGS_WEBHOOK_SECRET`; never place that secret in client code.
Opening Calories also performs a backup refresh in case a notification was missed.

---

## What friends experience

1. Open your link.
2. Click **Continue with Google**, pick their account, approve the basic name/email prompt.
3. They land in their own empty tracker (pre-filled with a little demo history the first time).
4. Everything they log saves automatically to your central Sheet, under their own rows.
5. Next time, on any device, signing in loads their data back.

They can use their own Claude account to estimate calories from food photos and to help
format workouts — then type the numbers into the app as before.

---

## Notes & limits

- **Data ownership:** all friends' data lives in your Sheet. Be transparent about that.
- **"Testing" vs "Published" consent screen:** in Testing, only emails you've added as
  test users can sign in (capped at 100). Publishing removes that cap and — because we only
  request name/email — does **not** trigger Google's heavy verification. Publish when ready
  to share widely.
- **The readable tabs:** the app also writes a per-user readable tab so you can browse
  anyone's log directly in the Sheet, alongside the raw `UserData` tab.
- **Security:** the powerful service-account key lives only in Vercel's server environment,
  never in the browser. Friends' browsers only ever hold their own sign-in token, and the
  server verifies it on every request so nobody can impersonate anyone else.
- **Cost:** Vercel's free tier and Google Sheets API free quotas comfortably cover a
  friends-group. No database, no monthly fee.
# Optional Strava connection

1. Register AthleteOS in [Strava API settings](https://www.strava.com/settings/api). Set the authorization callback domain to `strength-log-webapp.vercel.app` (hostname only).
2. Apply `supabase/server-openrouter.sql` to the AthleteOS Supabase project. This upgrades the existing server-only Vault functions to support Strava tokens.
3. In Vercel Production, set `STRAVA_CLIENT_ID`, `STRAVA_CLIENT_SECRET`, `STRAVA_REDIRECT_URI=https://strength-log-webapp.vercel.app/api/strava`, and `STRAVA_WEBHOOK_TOKEN` (a long random URL-safe value). Keep the client secret and webhook token sensitive, and retain the existing server-only `SUPABASE_SECRET_KEY`. Redeploy.
4. Register the [Strava webhook subscription](https://developers.strava.com/docs/webhooks/) using the API client ID and secret. Set the callback URL to `https://strength-log-webapp.vercel.app/api/strava?webhook=<STRAVA_WEBHOOK_TOKEN>` and set the verification token to the same value. Keep the callback URL private.
5. On production, open Account and click **Connect Strava**. Open Cardio to see supported runs and rides among the latest 100 activities. The live view is separate from saved cardio, so it never adds a second copy of an existing log.
