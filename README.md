# AJ Live Control Center

Multi-channel YouTube Live manager (Render + Neon). **v3 UI**: poora interface AJ Uploader ki black-red glass theme mein bana hai, aur AJ Uploader jaisa access system (codes, meyaad, daily limits) jodd diya gaya hai. YouTube/OAuth/encryption wala backend logic pehle jaisa hi hai.

## Pages
| Page | Kaam |
|---|---|
| `/` Home | Stats, **Start All / Stop All**, aaj ki limit, connected channels, recent activity |
| `/golive` | Ek ya kai channels par Create / Schedule. Common title / description / schedule + har channel ke liye alag title/description |
| `/broadcasts` | Filters (All / Live / Upcoming / Ended), Start All, Stop All, selected Start/End, per-row controls, "Sync from YouTube" |
| `/broadcasts/:id/edit` | Title, description, tags, reusable stream bind, thumbnail |
| `/channels` | Google accounts + channels, refresh, sync, disconnect |
| `/history` | Aakhri 100 actions |
| `/admin` | Access codes, users, meyaad (+30 din / badhao / ghatao), limits, band/activate, user delete |
| `/join` | Access code se naya user judta hai |
| `/account` | Password change, account delete |

## Start All / Stop All
* **Start All** sirf wahi broadcasts start karta hai jo `created/ready/testing` mein hain, agle **24 ghante** ke andar schedule hain aur jinme reusable stream **bound** hai. Bina bind wale "skipped" dikhte hain.
* **Stop All** abhi `live` sabhi broadcasts ko end karta hai (encoder band nahi hota).
* Start tabhi hota hai jab YouTube us stream ko `active` dikhaye (encoder se video aa raha ho).
* Daily Start/End limit ka dhyan rakha jata hai; limit se zyada wale failures mein dikhte hain.

## Admin access (AJ Uploader jaisa)
* Code banao: meyaad (30/60/90/180/365/permanent ya custom din) + max channels + daily create/start/end/thumbnail limits.
* User `/join` par code daalkar judta hai. Meyaad khatam hone par login band ho jata hai; admin din badha/ghata sakta hai.
* Daily limit ka din raat 12 baje (default `Asia/Kolkata`, env `LIMIT_TZ`) badalta hai.

## Prototype capabilities

- Multi-user login with admin and standard-user roles.
- Admin creates users, suspends/reactivates accounts, and configures channel and daily operation limits.
- Each user connects their own Google identity through OAuth; channel/account records are tenant-scoped.
- YouTube channel discovery and refresh.
- Single-channel Create / Schedule Live.
- Bulk Create / Schedule across selected channels with per-channel success/failure reporting.
- Select an existing reusable YouTube Live Stream and bind it to a broadcast. The app never displays or stores the stream key.
- Individual and bulk Start / End with per-channel results. Start checks that the linked YouTube stream is `active`.
- Edit broadcast title, description and tags; upload a thumbnail directly to YouTube (temporary upload file is deleted after request).
- Activity history, account disconnect, user password change, and user data deletion flow.
- Privacy, Terms and Data Deletion prototype pages.
- PostgreSQL-backed sessions, encrypted OAuth tokens, password hashing, CSRF checks, login/OAuth rate limits, and Render proxy trust configuration.

## Important workflow notes

1. Connect the Google account that has permission to manage the target YouTube channel.
2. Create or schedule a broadcast. For bulk creation, the broadcasts are created first; open each broadcast's Edit page to bind the correct reusable stream for that channel.
3. Bind the existing reusable Live Stream resource whose key is already configured in the external encoder.
4. Start the YouTube broadcast only after YouTube reports the linked stream as `active`.
5. Ending a broadcast in AJ Live ends the YouTube broadcast object; it does **not** stop the external encoder.

The YouTube stream resource/key is managed by YouTube and the external encoder. AJ Live does not generate or reveal stream keys and does not guarantee 24/7 availability.

## Render + Neon setup

1. Push the project to GitHub and connect it as a Render Web Service.
2. Build command: `npm install`
3. Start command: `npm start`
4. Add the environment variables from `.env.example` to Render.
5. Set `APP_BASE_URL` to the exact Render service URL.
6. Set `GOOGLE_REDIRECT_URI` to `https://YOUR-RENDER-SERVICE.onrender.com/auth/google/callback` and add the exact same URL under the OAuth Web Client's Authorized redirect URIs.
7. Set a strong `ADMIN_USERNAME` and `ADMIN_PASSWORD`. On first boot the app creates the bootstrap admin user. Existing legacy admin users with no password hash are initialized from these variables.
8. Set `SESSION_SECRET` to a long random secret and `TOKEN_ENCRYPTION_KEY` to exactly 64 hex characters (32 random bytes). Do not reuse secrets.
9. Keep the Neon connection string private. `DATABASE_URL` should use SSL.

Useful command to generate a token-encryption key:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

## Database migration

Migrations run automatically on service startup and are additive. Existing `google_accounts`, `channels`, `broadcasts`, and `activity_logs` tables are retained. Existing unowned Google accounts are assigned to the bootstrap admin on startup.

## Google OAuth

The OAuth request uses YouTube management scope plus `openid`, `email`, and `profile` so the app can identify the authorizing Google user. Configure the OAuth consent screen and add test users if the project remains in Testing mode. Public rollout requires completing Google's applicable verification, API Services compliance and quota processes; this software cannot guarantee approval or quota increases.

## Prototype release checklist

Before showing this publicly or allowing wider use:

- Public contact email configured on the login, Privacy Policy, Terms of Use and Data Deletion pages: `abhijangra9053@gmail.com`. Ensure this inbox is monitored. Review the policy/terms against the live production data flows before public release.
- Complete Google OAuth verification / YouTube API compliance and quota requirements applicable to the project.
- Test with a non-production YouTube channel first, including account separation, stream binding, bulk partial failures, thumbnail upload and data deletion.
- Review user limits after changing them; channel limits also gate which channel records are accessible to standard users.
- Use strong secrets and never share `.env`, OAuth client secrets, Neon credentials, access tokens, refresh tokens, or stream keys.

## Validation

Run `npm run check` to syntax-check the JavaScript files. This is a prototype source build; a successful syntax check does not replace an end-to-end test against a real Google OAuth client, YouTube channel and Neon database.
