# CodeDex auth service

Accounts, logins, roles, permissions, notifications, premium and coins (Fastify, TypeScript, MongoDB, Redis). [codedex-infra](https://github.com/vdroid1331/codedex-infra) explains how to run it with the other services.

## Run it

You need Node.js 24, MongoDB and Redis.

    npm install
    cp .env.example .env
    npm start

Fill in `AUTH_SECRET` and `INTERNAL_API_KEY` in `.env` first. The second is the same in all services. Without `SMTP_URL`, emails are written to the log, except in production. Any SMTP server works. In codedex-infra, Mailpit catches all emails.

`npm run lint` checks the code. `npm test` skips the tests of the API unless it gets databases **that it may empty**:

    TEST_DB_URL=mongodb://127.0.0.1:27017/codedex_auth_test TEST_REDIS_PORT=6379 npm test

## How logging in works

- **Access token:** a JWT signed with Ed25519, for 15 minutes. The browser keeps it in memory. Other services check it with the public key from `/.well-known/jwks.json`, so they don't have to ask this service.
- **Refresh token:** 256 random bits in an `HttpOnly` cookie, for 30 days. Only its hash is stored. Each one works once, and using an old one again ends the whole session, because it was probably stolen. For 10 seconds that is allowed, in case a page is reloaded at a bad moment.
- **Taking tokens back:** after a new role, a new password, a suspension or logging out, a key in Redis makes other services refuse access tokens from before.
- **Passwords** are hashed with Argon2id. **Two-factor login** uses codes from an authenticator app (TOTP) or recovery codes. Each code works once.
- **Email addresses:** an account is only made once the link in the email was opened. Answers are the same whether or not an address has an account.
- **Limits** per address and per account stop guessing.

## Endpoints

All below `/api/v1/auth`:

| Route | What it does |
|---|---|
| `POST /register`, `/verify-email` | Sends a link, then makes the account |
| `POST /login`, `/2fa/verify` | Logs in. With two-factor login, `/login` answers with a challenge for `/2fa/verify` |
| `POST /refresh`, `/logout` | Use the cookie |
| `POST /password/forgot`, `/password/reset` | Sends a link, then changes the password and logs out all devices |
| `GET /oauth`, `/oauth/:provider`, `/oauth/:provider/callback` | Login with Google or GitHub |
| `POST /2fa/enable`, `/2fa/confirm`, `/2fa/disable` | Two-factor login |
| `GET /me`, `GET /sessions`, `DELETE /sessions/:id` | The user, and the devices they are logged in on. The list takes `page` and `limit` |

`GET /api/v1/users/by-name/:username` is for everyone, and shows the id, the username and when the account was made.

### For the admin panel

| Route | Permission | What it does |
|---|---|---|
| `GET /api/v1/admin/users`, `/users/:id` | `user:suspend` | Searches users, or shows one |
| `PUT /api/v1/users/:id/status` | `user:suspend` | Suspends a user with a reason, and optionally until a date, or ends that |
| `DELETE /api/v1/users/:id/sessions` | `user:suspend` | Logs a user out everywhere |
| `PUT /api/v1/users/:id/roles` | `role:assign` | Changes roles |
| `GET /api/v1/admin/audit-logs`, `/audit-logs/export` | `audit:read` | The audit log, in pages or as CSV |
| `PUT /api/v1/admin/settings` | `settings:manage` | Announcement, maintenance, and whether people can sign up, submit, run code and ask the AI |
| `PUT /api/v1/admin/languages` | `queue:manage` | Turns languages on and off |

Nobody can change themselves, or someone who may do more than they. `GET /api/v1/settings` is for everyone. The other services read the settings from Redis.

**Audit log:** every change is written to it before it happens, with who, what, before and after. If that fails, nothing is changed. Other services send their entries to `POST /internal/audit-logs`, which the gateway doesn't expose. No route changes or deletes entries.

## Notifications

Other services add jobs to `NotificationQueue`. Each has the facts, the users and the key of the event. This service saves a notification for every user who wants it, publishes it on `notification:new` for the socket service, and sends emails.

All below `/api/v1/notifications`, and only for the user's own:

| Route | What it does |
|---|---|
| `GET /` | In pages, newest first. With `unread=true`, only those |
| `GET /unread-count` | How many are unread |
| `PUT /:id/read`, `PUT /read` | Marks one or all as read |
| `GET`, `PUT /settings` | For each topic, whether to be told in the app and by email. Emails are off at first, and what moderators do is always shown in the app |

- **Once:** user and key are a unique index, so a job that runs again after a crash tells nobody twice. Only if it crashes right after sending an email can that one arrive again.
- **Few emails:** about the same post, there is one email a day until the user has looked.
- Notifications are deleted after 90 days. Suspended users get none.

## Premium

Users pay in advance for a month or a year, and it doesn't renew by itself. While it lasts, their access token has the permission `premium:use`. Admins have it anyway.

All below `/api/v1/billing`:

| Route | What it does |
|---|---|
| `GET /` | For everyone: the plans, and whether they can be bought |
| `POST /checkout` | Makes an order for a `plan` and answers with the page where the user pays |
| `GET /orders`, `/orders/:id` | The user's orders, in pages |
| `POST /webhooks/:provider` | News from the payment provider |

- **Only the webhook counts.** Coming back from the payment page proves nothing. A webhook needs a valid signature that is at most 5 minutes old, and the amount of the order.
- **News can come twice, or in the wrong order.** So the end of premium is always computed from all paid orders. A refund takes away what its order gave.
- **The provider can be replaced.** `src/payments.ts` has the interface `PaymentProvider`, with two functions: one starts a payment, the other checks and reads a webhook. For now there is only `mockPayments`, which talks to the test provider in codedex-infra: no money moves. Razorpay or another one would be a second one of these.

Without `PAYMENT_KEY` and `PAYMENT_WEBHOOK_SECRET`, nothing can be bought, and everything else works.

## Coins

Users earn coins by practicing, and swap them for things in the store. They can't be bought, sent or paid out. The rewards and prices are in `coins.ts` of codedex-shared.

All below `/api/v1/coins`, and only for the user's own:

| Route | What it does |
|---|---|
| `GET /` | The balance, and how far the user is with this month's rewards |
| `GET /entries` | What was earned and spent, in pages |
| `POST /visits` | Counts today's visit. 30 days in a row give more |
| `POST /purchases` | A month of premium, or a missed day for the streak |

- **From other services:** the submission service reports solved daily problems and rated contests through `CoinQueue`, and asks `GET /internal/users/:id/filled-days` for streaks.
- **Days** begin at midnight in India (IST) for everyone, like those of the daily problem and of streaks.
- **Once:** each entry has a key, such as `daily:2026-12-30`. User and key are a unique index, so a job that runs again gives nothing twice.
- **Never below zero:** the balance is the sum of all entries, and purchases have a number that is unique, too. Of two at the same time, one fails and looks at the balance again. This needs no transactions.
- **Premium** for coins counts like a paid month, from when it was bought.

## Roles

Code checks permissions, never roles. Roles are lists of permissions in the `roles` collection, which starts with those in `src/roles.ts`: `user`, `setter`, `moderator`, `admin` and `super-admin`. The last three only work with two-factor login.

The first admin is made on the command line:

    npm run cli -- roles me@example.com super-admin

With Docker Compose: `docker compose exec auth node dist/cli.js roles me@example.com super-admin`

## Login with Google or GitHub

Optional and free. Without credentials in `.env`, their buttons are not shown.

- **GitHub:** Settings → Developer settings → OAuth Apps. The callback is `<AUTH_URL>/api/v1/auth/oauth/github/callback`.
- **Google:** Cloud Console → Google Auth Platform → Clients → Web application. The redirect URI is `<AUTH_URL>/api/v1/auth/oauth/google/callback`.

An existing account is used if the provider has verified the same email address.
