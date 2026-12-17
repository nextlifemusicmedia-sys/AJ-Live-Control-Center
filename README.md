# AJ Live Control Center

Separate Render-hosted web app for managing YouTube Live broadcasts using the official YouTube Data API. Neon PostgreSQL stores connected Google authorizations, channel records, broadcast history and settings. FMpack remains the encoder and continues sending video to the configured YouTube stream key.

## Included in this first build

- Admin-protected dashboard
- Google OAuth connection flow
- Channel discovery for each authorized Google identity
- Channel list and channel-specific broadcast list
- Create and schedule a broadcast
- Select an existing reusable Live Stream (for FMpack stream-key workflow)
- Bind broadcast to selected stream
- Start broadcast only after YouTube reports the bound stream is `active`
- End broadcast
- Update title, description and tags
- Upload custom thumbnail
- Neon PostgreSQL persistence
- Encrypted refresh/access tokens at rest
- Render deployment configuration

## Important account note

Authorize each Google identity / Brand Account context that should be managed. Google OAuth does not grant access to channels merely because they are visible in another browser profile. After connecting, check the discovered channel list. If a Brand Account channel is missing, connect it using the Google account/Brand Account authorization context that has permission to manage that channel.

## Google Cloud setup

1. In the existing Google Cloud project, enable **YouTube Data API v3**.
2. Create/use an OAuth Client ID of type **Web application**.
3. Add this exact Authorized redirect URI:
   `https://YOUR-RENDER-SERVICE.onrender.com/auth/google/callback`
4. Add your Render URL to Authorized JavaScript origins if Google asks for it.
5. OAuth consent screen must include the YouTube scope used by this app:
   `https://www.googleapis.com/auth/youtube`
6. If the project is in Testing mode, add the Google accounts that will authorize the app as test users. For broad production use, complete Google's verification/compliance requirements.

## Neon setup

1. Create a Neon project and database.
2. Copy the pooled connection string (`DATABASE_URL`) and keep `sslmode=require`.
3. The app automatically creates its tables at startup. You can also run `npm run db:migrate`.

## Render setup

1. Push this folder to a new GitHub repository.
2. Create a Render **Web Service** from that repository.
3. Build command: `npm install`
4. Start command: `npm start`
5. Add all environment variables from `.env.example`.
6. Set `APP_BASE_URL` to the final Render URL.
7. Set `GOOGLE_REDIRECT_URI` to `${APP_BASE_URL}/auth/google/callback`.
8. Set `TOKEN_ENCRYPTION_KEY` to exactly 64 hexadecimal characters (32 random bytes). Generate locally with:
   `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
9. Set strong unique values for `ADMIN_PASSWORD` and `SESSION_SECRET`.

## How to use

1. Open the Render URL and sign in with `ADMIN_USERNAME` / `ADMIN_PASSWORD`.
2. Click **Connect Google / YouTube** and authorize the Google account.
3. Refresh channels. Select the correct channel.
4. Create a scheduled broadcast. Select the existing reusable Live Stream that FMpack is already feeding.
5. Start Live only when the stream status is `active`.
6. End Live when required. This ends the YouTube broadcast; it does not stop the FMpack process.

## Current scope / limitations

- This is a first deployable implementation, not a guarantee of YouTube API quota approval or access to every Brand Account.
- API operations are subject to YouTube channel eligibility, OAuth authorization, API quota, stream status and YouTube's own restrictions.
- Reuse is implemented by selecting an existing reusable Live Stream resource and binding a broadcast to it. It does not create or reveal stream keys.
- The app never stores or displays stream keys. FMpack keeps managing the encoder and stream key.
- Thumbnail uploads use YouTube's `thumbnails.set` API and may have quota cost.
- Bulk actions are deliberately not enabled in this first build. Verify one channel end-to-end before enabling large batches.
- Do not share `.env`, OAuth client secret, session secret, encryption key, or database URL.

## Safety

The Start button checks the associated stream's status before calling `liveBroadcasts.transition` to `live`. YouTube requires the stream to be active before the transition. The End button transitions the broadcast to `complete`; it does not stop the encoder.
