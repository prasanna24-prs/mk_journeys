# MK JOURNEYS — Strangers Trip

Customer website and Express/Prisma API for MK JOURNEYS Strangers Trip bookings. Customer booking requests and seat holds are stored in PostgreSQL; booking approval, payment-status recording, and ticket issuance are administrator controlled.

## Requirements

- Node.js 20+
- PostgreSQL 14+
- SMTP service for email verification and password reset

## Setup

Install the frontend and API packages:

```powershell
npm install
npm --prefix server install
```

Copy `server/.env.example` to `server/.env` and set a real PostgreSQL `DATABASE_URL`, the public app URL and allowed web origin. Configure SMTP before enabling customer registration or password recovery. Set `INITIAL_ADMIN_EMAIL` and a unique `INITIAL_ADMIN_PASSWORD` (at least 12 characters) to create the first administrator. Do not commit `.env` files.

Copy `.env.example` to `.env.local` for Vite. Locally, leave `VITE_API_BASE_URL` empty so Vite proxies `/api` requests to the API. In production, set it to the HTTPS API origin when the frontend and API are on different hosts.

Create/update the database and initialize the first trip and 21 seats:

```powershell
npm run db:generate
npm run db:migrate
npm run db:seed
```

Start the API and frontend in separate terminals:

```powershell
npm run dev:api
npm run dev
```

The Vite server proxies `/api` requests to `http://127.0.0.1:3000` by default. Keep `npm run dev:api` running while using the frontend; set `VITE_API_PROXY_TARGET` in `.env.local` only when the API uses a different address.

## Production setup (not deployed)

The API is a persistent Node.js service. Build it with `npm run build:api` and start it with `npm --prefix server start`. The frontend build is `npm run build`. A static frontend host (for example Vercel, Netlify, or Cloudflare Pages) can route `/api` to the API, or set `VITE_API_BASE_URL` to the API origin. The API requires a separately managed PostgreSQL database and HTTPS. No host or plan has been selected.

Use distinct development, test, and production databases. Production startup validates HTTPS origins, TLS-enabled PostgreSQL (`sslmode=require` or stronger), and secure cookies, connects to PostgreSQL, and verifies that migrations, the 21-seat trip, and an administrator already exist; it does not seed or modify production data automatically. After an approved backup and deployment plan, apply the existing additive migrations with `npm run db:migrate` and initialize the database once with `npm run db:seed`. Do not point production at `mk_journeys_test`.

For frontend/API hosts on different sites, set `SESSION_SAME_SITE=none` (which requires `SESSION_SECURE=true`) and allow only the frontend HTTPS origin in `WEB_ORIGIN`. Use `SESSION_SAME_SITE=lax` for same-site subdomains. Configure `COOKIE_DOMAIN` only when the frontend/API cookie must be shared across subdomains of the same registrable domain.

## Implemented

- React customer home, login, registration, email verification, password recovery, seat selection, passenger details, booking status, and profile pages.
- The supplied interactive 21-seat layout, with seat overlays aligned to the supplied neon coach reference and availability read from the API.
- Express API with input validation, Argon2id password hashing, hashed opaque session tokens, HTTP-only cookies, origin checks, rate limits, role-based admin routes, and centralized errors.
- Prisma/PostgreSQL models and an initial SQL migration for users, passengers, trips, locks, bookings, tickets, payments, and admin activity.
- Transactional temporary seat holds and booking submissions, request idempotency, passenger duplication checks, manual admin approval and payment tracking.
- Administrators can disable free seats; locked or allocated seats cannot be disabled, and the API refuses holds or bookings for disabled seats.
- Ticket preview and a print-ready, custom-template PDF with an opaque-token QR verification link, available only after admin booking approval and payment verification. Scanning the QR opens a public verification page that excludes contact, address, emergency-contact, and identity information.
- The administrator dashboard includes a camera-based QR ticket scanner and manual reference/token lookup. Its protected `POST /api/admin/tickets/verify` endpoint checks live booking, payment, ticket, and token status, returns only the passenger details needed for verification, and audits scans without logging QR tokens. The public verification response remains limited.
- Administrator booking, passenger, seat, payment, trip, report, settings, and activity-log endpoints.
- WhatsApp click-to-chat links are prepared for manual administrator use. Opening a link does not send a message automatically.
- Optional WhatsApp Business Cloud API notifications use a database outbox, deduplication keys, bounded retries, delivery webhooks, and customer opt-in. Only explicit HTTP 429 responses are retried; ambiguous delivery outcomes are marked for review rather than automatically resent. The worker runs only when `NODE_ENV=production` and `WHATSAPP_ENABLED=true`; development and tests never send notifications. Manual click-to-chat remains available.

## Configuration and limitations

- Email verification and reset delivery require SMTP credentials. The app intentionally refuses registration until SMTP is configured.
- SMTP settings are `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, and `MAIL_FROM`. Delivery failures are logged without message contents, passwords, or tokens. Password recovery keeps a generic response to avoid exposing account existence.
- WhatsApp phone number is configurable in admin settings or `ADMIN_PHONE`; no number is hardcoded and the site does not claim that a message was sent.
- To enable the official WhatsApp integration, arrange a verified Meta Business/WhatsApp Business Platform account, an access token, a phone-number ID, a verified webhook endpoint, and an approved template named by `WHATSAPP_TEMPLATE_NAME`. The configured template must have three body parameters, in order: event, booking reference, and status. Set `WHATSAPP_ENABLED=true`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_WEBHOOK_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_TEMPLATE_NAME`, `WHATSAPP_TEMPLATE_LANGUAGE`, `WHATSAPP_ADMIN_TO`, and optionally `WHATSAPP_API_VERSION` (default `v27.0`, matching the current [Meta Graph API version list](https://developers.facebook.com/docs/graph-api/changelog/)). No real messages are sent in development or tests. Customer messages are queued only after explicit booking-form consent.
- `VITE_API_BASE_URL` is public frontend configuration, not a secret. SMTP, database, session, admin bootstrap, and WhatsApp values belong only in the API environment.
- `APP_TIME_ZONE` controls the booking date/time shown on generated tickets and their public verification pages. It must be an IANA timezone; the default is `Asia/Kolkata`.
- The default Express rate-limit store is process-local; use a shared store before horizontal API scaling.
- Optional Aadhaar values are encrypted with AES-256-GCM and never included in customer/admin list responses. Configure a persistent base64-encoded 32-byte `AADHAAR_ENCRYPTION_KEY` before collecting them; keep the key in a secret manager and back it up separately. Losing the key makes stored values unrecoverable.
- The backend requires a real PostgreSQL database. The sample `DATABASE_URL` is only a placeholder.
- The current API production dependency audit reports five high-severity advisories. The available fixes require major-version upgrades to Prisma, Nodemailer, and Zod; complete compatibility work and rerun the audit before deploying.
- Do not deploy until the database, SMTP, production origins, TLS, administrator credentials, and backup/retention policies are configured.
- The site does not collect Aadhaar numbers, show trip destinations or prices, or process online payments.

## Commands

```powershell
npm run build
npm run build:api
npm run test
```

`npm run test` runs the API unit, configuration, mocked SMTP/WhatsApp, and authorization tests. The browser workflow test uses a real, local PostgreSQL test database; it applies migrations, creates temporary customer/admin accounts, starts the API and Vite servers, and removes its booking/user fixtures afterward. It will only connect to a local database with `test` in its name:

```powershell
$env:TEST_DATABASE_URL = "postgresql://postgres:your-password@localhost:5432/mk_journeys_test?schema=public"
npm run test:e2e
```

The browser test checks the customer booking flow through admin approval/rejection and ticket issuance. It deliberately does not send real email or WhatsApp messages. SMTP and Meta Cloud API unit tests use mocked transports/responses; configure provider credentials and approved templates separately before enabling production delivery.
