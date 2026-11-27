# Accumulated Fatigue backend

Small Node service for accumulatedfatigue.com: signups, the daily send, open and click tracking, the archive, admin stats and the Bluesky post. Data lives in a Neon Postgres database. The tables are created automatically on start.

## Deploy on Render

- Runtime: Node
- Build command: `npm install`
- Start command: `npm start`
- Plan: Free

## Environment variables (set in Render, never in this repo)

| Name | What it is |
| --- | --- |
| `DATABASE_URL` | Neon connection string |
| `PUBLIC_BASE_URL` | This service's own URL, used in unsubscribe links |
| `RESEND_API_KEY` | Resend API key |
| `RESEND_WEBHOOK_SECRET` | Resend webhook signing secret (`whsec_...`) |
| `TURNSTILE_SECRET` | Cloudflare Turnstile secret key |
| `ADMIN_PASSWORD` | Password for the admin page |
| `BLUESKY_HANDLE` | Bluesky handle |
| `BLUESKY_APP_PASSWORD` | Bluesky app password |
| `SEND_SECRET` | Shared secret the daily writer sends as `x-send-secret` |
| `ADMIN_API_SECRET` | Secret for `/functions/v1/resend-admin` |
| `ALERT_EMAIL` | Where the "issue didn't go out" alert goes |
| `BUFFER_API_KEY` | Buffer API key, used to post each issue to X |
| `IMPORT_TOKEN` | One-time token for the data import, remove afterwards |

## Routes

Same paths as the old Supabase functions, so the website only changes its base URL:
`/functions/v1/subscribe`, `unsubscribe`, `confirm-subscription`, `admin-subscribers`, `resend-webhook`, `resend-admin`, `archive`, `post-bluesky`, `post-x`, `track`, `send-newsletter`, and `/rest/v1/rpc/get_newsletter_stats`.

For the daily writer (header `x-send-secret`): `GET /api/credit-balance`, `POST /api/outlet-checks`, `POST /api/x-scoops`, `GET /api/send-status`, `GET /api/watchdog`.
