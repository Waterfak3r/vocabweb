# API Contracts

## Transport

- All application endpoints live under `/api` and use JSON except empty responses, pronunciation audio, and account-avatar image bytes.
- Development uses `frontend/vite.config.ts` to proxy `/api` to `127.0.0.1:3000`; committed frontend environments set `VITE_API_BASE=/`.
- Production serves the SPA and API from one origin. Frontend API clients include `credentials: 'include'` for session cookies.
- Additional development origins are controlled by `FRONTEND_ORIGIN`, but cross-origin configuration does not replace the same-site session design.

Frontend network calls belong in `frontend/src/data/`. URL construction uses `resolveApiBase`, and response bodies are treated as `unknown` until runtime parsers validate them.

## Contract Ownership

- Express routes and middleware are centralized in `backend/src/app.ts`.
- Study/workspace request parsing belongs in `backend/src/study/validation.ts`; authentication inputs are parsed in `backend/src/auth.ts`.
- Backend domain and store DTOs live primarily in `backend/src/study/types.ts` and `backend/src/words/types.ts`.
- Frontend response types and parsers live with their clients, especially `workspaceApi.ts`, `backendWordRepository.ts`, and `engagementApi.ts`.
- There is no generated shared API package. Any contract change must update both sides and their tests in one coordinated change.

## Errors and Status Codes

API errors use the stable JSON envelope:

```json
{
  "error": {
    "code": "STABLE_MACHINE_CODE",
    "message": "Human-readable message"
  }
}
```

Keep existing HTTP status meanings and machine error codes backward compatible. Frontend clients distinguish expected results such as `401` or `404` from infrastructure failures and invalid payloads. New endpoints should follow adjacent route and parser tests rather than inventing a second error format.

## Authentication and Identity

- Passwords are stored as salted scrypt records. Password verification work is capacity-limited in the app.
- Login and registration create a cryptographically random session token. The browser receives the token in an HttpOnly cookie; SQLite stores only its SHA-256 hash.
- Session cookies use same-site behavior and become `Secure` under production security. Correct `TRUST_PROXY` configuration is required when HTTPS terminates at a proxy.
- `POST /api/auth/logout` revokes the current session and clears the cookie; account password changes revoke other sessions.
- `GET /api/auth/me` is the frontend's source of truth for signed-in state; an absent or expired session returns `204` so anonymous page loads are not logged as HTTP errors. Older clients that treated `401` as anonymous remain compatible.
- Auth DTOs expose `avatarUrl: string | null` on current servers. The URL contains an opaque replacement version and never embeds image data; clients remain compatible with older DTOs where the field is absent.
- `PUT /api/account/avatar` accepts an authenticated raw JPEG, PNG, or WebP body up to 512 KiB. `DELETE /api/account/avatar` restores the generated initials, and `GET /api/account/avatar/:version` serves only the current session account's exact current version.
- Community surfaces use `GET /api/avatars/:version`, a public current-version lookup that does not require a session and never includes account ids. Message and catalog DTOs expose `avatarUrl` the same way; guests and accounts without an upload receive `null`.
- `GET /api/site-settings` returns a short `donationImageUrl`. Stored data-URL images are exposed at `GET /api/site-settings/donation-image` instead of being inlined in the JSON.
- Catalog cards include `contributors`: publisher first, then people with merged contributions, each with `username`, `avatarUrl`, and `mergedCount`. Internal user ids stay off the wire.

`X-Vocab-Client-Id` is a browser-readable identifier for anonymous data partitioning, not a credential:

- without a valid session, it selects an unclaimed anonymous data space;
- with a valid session, the server always selects the account's bound client ID, regardless of the header;
- a client ID already claimed by an account cannot be reused anonymously;
- registration/login may merge eligible anonymous state into the account data space.

## Endpoint Families

- `/api/words` and `/api/pronunciations` — dictionary definitions, suggestions, and pronunciation metadata/audio.
- `/api/auth` and `/api/account` — session lifecycle, profile security, export, and deletion.
- `GET /api/account/profile` requires an active session and returns the account's 90-day study metrics, daily activity, streaks, and recent learning history. Its client identity is always taken from the session user, not `X-Vocab-Client-Id`.
- `GET /api/account/export` downloads a complete data archive. Word content is content-addressed by the same `dictionary_entries` identity used in SQLite persistence: wordbooks and import-draft entries reference `entryId` values into a deduplicated `dictionary` section, catalog uploads keep metadata plus their `sourceWordbookId`, and revisions keep diff keys and stats instead of full word lists.
- `/api/my` and `/api/study` — personal wordbooks, imports, preferences, dashboards, rounds, and learning events.
- `/api/catalog` and account contribution routes — public/unlisted wordbooks, favorites, publishing, revisions, contributions, merges, and reverts.
- search, feedback, site-setting, and message routes — engagement data and threaded communication.
- `/api/health/live`, `/api/health/ready`, and `/api/health` — process liveness and dependency readiness.

### Study Round Payloads

- Study-round start, resume, read, rotate, answer, and conflict responses expose a `StudyRoundView`.
- `StudyRoundView.currentWord` is the fully validated learning-queue item matching `queue[0].wordId`, or `null` when the queue is empty or its legacy reference is unavailable.
- `currentWord` is derived from the learner's current wordbook and event history inside the same store snapshot as the round response. It is never persisted in `ClientData.studyRounds`.
- New-word and flashcard review clients render from `currentWord`; they do not need to download the complete personal wordbook. Full word lists remain separate, explicit operations for import, export, dictation, and word management.
- `StudyRoundView.preview` (optional) gives the next-review instant for each rating of the current word under FSRS, plus `alreadyRatedToday` when another rating today would not move the schedule. `canUndo` and `mistakes` back the undo button and the end-of-group mistake list. All three are additive; older clients ignore them.
- `POST /api/study/rounds/:id/undo` with `{ revision }` reverts the most recent answer in the round (up to 20 steps). It removes only the learning events that answer appended and restores the round queue saved with it; events from earlier answers, other rounds, and older history are never touched. It returns the updated `StudyRoundView` or a revision conflict.
- Start and read responses (`POST /api/study/rounds`, `GET /api/study/rounds/:id`) also carry `words` (every word of the round, answered or still queued, as a learning-queue item) and `previews` (rating preview per word id). Mutation responses stay compact. The browser uses them to advance the round locally without a request per card.
- `POST /api/study/rounds/:id/sync` with `{ operations: [...] }` (1–200 items) applies queued actions in order inside one write transaction. Each item is `{ type: "answer", taskId, response, operationId, revision, retryTaskId?, elapsedMs? }` or `{ type: "undo", operationId, revision }`. `retryTaskId` (UUID) names the re-test card a miss inserts, so client and server queues stay identical. `elapsedMs` is how long ago the answer was given, measured on the client's clock at send time (so clock skew cancels out); the server records `now - elapsedMs`, clamped to no earlier than the round start or the word's latest event and no later than now, so queued and offline answers keep their real learning day. Values above 24 hours are capped at 24 hours (a round lives about a day). A missing or invalid value means now. Every `operationId` is applied at most once, including after the answer was undone or the round finished, so resending a batch is safe. Responses: `200 { applied, round }`; `409 { error, applied, round }` when an operation no longer fits (operations before it stay applied; `round` is the full start/read view with `words` and `previews`); `404 { error, applied }` for a missing/expired round; `400` for malformed or duplicate operation ids. The single-answer and undo routes remain for older clients.
- `GET /api/study/rounds/:id/tasks/:taskId/options` accepts any queued task (for prefetch) and an optional `wordId` for a retry card the client has named but not yet synced.
- Study settings accept an optional IANA `timeZone`. Learning days roll over at 04:00 in that zone; the server's own `TZ` does not affect day boundaries. Clients send the browser zone once, when the account has none.
- The batch word action `restore-review` returns 标熟 (suspended) words to automatic review. Suspended words are reported with `suspended: true` in personal word lists.

## Wordbook Change Model

- Personal wordbook edits save immediately; there is no extra commit step for ordinary add, edit, delete, or study actions.
- Imports are the exception: parsing creates a recoverable draft, and the explicit import commit applies either append or whole-wordbook overwrite semantics.
- Publishing creates an independent catalog snapshot. Later personal edits stay private until the publisher explicitly previews and publishes another snapshot.
- Collaborators edit their own joined copy, preview a three-way diff, and submit a contribution. Only the publisher can merge it; merge, publisher updates, and reverts append immutable catalog revisions instead of rewriting revision history.
- A public wordbook with open contributions cannot become unlisted or private. The API returns `CATALOG_OPEN_CONTRIBUTIONS` with the pending count so clients cannot silently close submitted work.
- Merge and revert may remove words from the publisher's current source wordbook. Historical learning events remain in account history and export, while active study rounds for that source are ended because they may reference removed words.
- Contribution and revision response DTOs omit internal account IDs and private source-wordbook IDs. Contributor-owned source IDs appear only in authenticated preview requests that need them.

## Changing a Contract

Before finishing an API change:

1. Preserve or explicitly version existing behavior.
2. Update backend validation, response construction, and store interfaces as needed.
3. Update frontend DTO types, runtime parsers, and API methods.
4. Add focused backend route/store tests and frontend client/parser tests.
5. Run both package typechecks and tests; run the browser flow when account, marketplace, collaboration, or session behavior changes.

Authentication, session, authorization, and breaking API changes require senior review.
