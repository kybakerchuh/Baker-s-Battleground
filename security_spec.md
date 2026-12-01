# Security Specification & Threat Model — Baker's Battleground

## 1. Data Invariants
1. **Single Owner Isolation (`/users/{userId}`):** Every `/users/{userId}` document and `/users/{userId}/games/{gameId}` subcollection document belongs strictly to `userId == request.auth.uid`, with `request.auth.token.email_verified == true` for writes.
2. **No Blanket Private User Listing / Cross-User Reads:** Users cannot list `/users` or read another player's private save profile or game history.
3. **PII-Free Public Leaderboard Split Collection (`/leaderboard/{userId}`):** Public leaderboard documents store ONLY `uid`, `firstName` (`<= 40` chars), and integer counters (`totalKills`, `totalCorrect`, `totalAttempted`, `gamesPlayed`, `victories`, `updatedAt`). Full display names, emails, and photo URLs are never stored in `/leaderboard`.
4. **Owner-Verified Monotonic Leaderboard Writes:** Only verified owner `userId == request.auth.uid` can create or update `/leaderboard/{userId}`, atomically linked to `/users/{userId}` via `existsAfter`, with non-decreasing `totalKills`, `totalCorrect`, `totalAttempted`, `gamesPlayed`, and `victories`.
5. **Immutable Identity & Timestamps:** `uid` and `createdAt` cannot be changed after creation. `createdAt`, `updatedAt`, and `playedAt` must equal `request.time`.
6. **Strict Bounds & Schema:** Every string has bounded `.size()`, every ID matches `^[a-zA-Z0-9_\-]+$`, integer counters cannot be negative, rates stay in `[0, 100]`, and `totalCorrect <= totalAttempted` / `correct <= attempted` always holds.
7. **Immutable Game Logs:** Historical `games/{gameId}` records cannot be updated or deleted once recorded, and leaderboard records cannot be deleted by clients.
8. **Room-Code-Only Co-op Isolation (`/coopRooms/{roomCode}`):** Co-op rooms cannot be listed (`allow list: if false;`), require exact 6-character `^[A-Z0-9]{6}$` room codes to fetch (`allow get` when signed in), can only be created by the verified `hostUid`, allow joining only when `status == 'waiting'` and unclaimed, and restrict all updates strictly to `hostUid` or `guestUid` action allowlists with bounded native Maps/Lists.
9. **Split Co-op Sync Channel Isolation (`/coopRooms/{roomCode}/sync/{channelId}`):** Sync channels allow only `channelId in ['host', 'guest']`, cannot be listed (`allow list: if false;`), can only be read by the parent room's `hostUid` or `guestUid`, restrict `'host'` writes exclusively to `hostUid` (validated by `isValidHostSyncMap`), and restrict `'guest'` writes exclusively to `guestUid` (validated by `isValidGuestSyncMap`).

## 2. The "Dirty Dozen" Attack Payloads (All Must Return PERMISSION_DENIED)
1. **Unauthenticated Read/Write on Private User Data:** Reading or writing `/users/userA` with `request.auth == null`.
2. **Unverified Email Token:** Writing `/users/userA`, `/leaderboard/userA`, or `/coopRooms/ABC123` when `request.auth.token.email_verified == false`.
3. **Cross-User Read (IDOR):** User B reading `/users/userA` or `/users/userA/games/g1`.
4. **Cross-User Private & Room List Scraping:** User A listing `/users` or `/coopRooms` to enumerate private profiles or active room codes.
5. **UID Spoofing on Create:** User A creating `/users/userA` or `/leaderboard/userA` with `uid: "userB"`, or creating `/coopRooms/ABC123` with `hostUid: "userB"` or pre-filled `guestUid`.
6. **Shadow / Ghost Field / PII Injection:** Creating or updating `/users/userA`, `/leaderboard/userA`, or `/coopRooms/ABC123` with unexpected fields (`isAdmin: true`, `email: "..."`, `photoURL` in `/leaderboard`).
7. **Immutable Field Tampering (`uid` / `createdAt` / `hostUid` / `roomCode`):** Updating `/users/userA`, `/leaderboard/userA`, or `/coopRooms/ABC123` to alter `uid`, `hostUid`, `roomCode`, or `createdAt`.
8. **Fake Client Timestamp:** Creating or updating with `updatedAt != request.time`.
9. **Resource / ID Poisoning (>128 char ID / Oversized String / Unbounded Array):** Writing `/leaderboard/` + `'a'.repeat(200)`, injecting >40 chars in `firstName`, or >25 ICE candidates in `hostIce`.
10. **Negative / Monotonic Counter Tampering & Unauthorized Room Hijack:** Setting `totalKills: -5`, decrementing scores, or User C hijacking `/coopRooms/ABC123` when `guestUid` is already set.
11. **Orphan Subcollection / Leaderboard Create:** Creating `/users/userA/games/g1` or `/leaderboard/userA` without `/users/userA` existing after the transaction.
12. **History / Leaderboard Deletion:** Attempting `update` or `delete` on `/users/userA/games/g1`, or `delete` on `/leaderboard/userA`.
