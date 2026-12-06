# RAFZHUY PANEL — Killua Edition

Starter full-stack panel: React + Vite frontend, Express backend, SQLite database, JWT sessions, password hashing, server-side math challenge, Free quota (2 successful/attempted API requests per UTC day), VIP toggle for admin, request history, and WhatsApp Cloud API reaction integration.

## Important API limitation
This project sends **one reaction emoji to one individual WhatsApp message** using the official WhatsApp Cloud API. It does **not** react to WhatsApp Channel posts. You need the recipient number and the `wamid` of an incoming message delivered to your WhatsApp Business webhook. This is not a public channel-reaction/like service.

Meta request shape: `POST https://graph.facebook.com/{version}/{PHONE_NUMBER_ID}/messages` with `messaging_product`, `to`, `type: "reaction"`, and `reaction: { message_id, emoji }`.

## Requirements
- Node.js 20+ recommended
- A Meta developer app with WhatsApp product configured
- WhatsApp Business phone number / Phone Number ID
- Access token with permission to send messages (keep it server-side)

## Run locally
1. Extract this ZIP.
2. Copy `.env.example` to `.env`.
3. Set a random `JWT_SECRET` (32+ characters), `ADMIN_EMAIL`, and a strong `ADMIN_PASSWORD`.
4. Set `META_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, and `GRAPH_API_VERSION` from your Meta app.
5. Install and run:
   ```bash
   npm install
   npm run dev
   ```
6. Open `http://localhost:5173`. Backend runs on `http://localhost:3001`.

For production, build frontend with `npm run build`, configure HTTPS and `CLIENT_ORIGIN`, and serve the `dist` folder through a production web server/reverse proxy. Add a proper CAPTCHA provider, email verification/password reset, audit logging, database backups, webhook signature validation, and stronger operational monitoring before exposing publicly.

## Admin
The first admin is created on first server start if `ADMIN_EMAIL` and `ADMIN_PASSWORD` are set. Admin can grant/remove VIP from registered users in User Management.

## Security
- Never put Meta access tokens in frontend code or commit `.env`.
- Rotate tokens if exposed.
- Do not use this starter as-is for public production without security review.
- Free quota is counted by UTC date.
- The math challenge is a basic anti-bot check, not an enterprise CAPTCHA.
