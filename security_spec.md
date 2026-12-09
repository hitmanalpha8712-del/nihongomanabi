# Security Specification — SathStudy

## 1. Data Invariants
1. Public user profiles (`/users/{userId}`) contain zero PII; email addresses live exclusively in `/users/{userId}/private/info` readable only by the owning UID.
2. Every study room subcollection (`members`, `messages`, `notes`, `flashcards`, `tasks`) enforces the Master Gate: the caller must exist in `/rooms/{roomId}/members/{request.auth.uid}`.
3. Document IDs across all paths must match `^[a-zA-Z0-9_-]+$` and fit within strict length bounds.
4. All creation timestamps (`createdAt`, `joinedAt`, `completedAt`) and update timestamps (`updatedAt`) must equal `request.time`.
5. Authors and hosts cannot be spoofed (`senderId`, `authorId`, `hostId`, `uid` must equal `request.auth.uid` on create and remain immutable on update).
6. List queries never delegate security to the client; every `allow list` validates `resource.data` or membership directly.

## 2. Adversarial "Dirty Dozen" Payloads (Expected: PERMISSION_DENIED)
1. **Identity Spoofing on Room Create**: `{ id: "ROOM-1", title: "Bio", subject: "Science", hostId: "victim-uid", hostName: "Alice", createdAt: serverTimestamp, updatedAt: serverTimestamp }`
2. **Self-Assigned Host Role on Join**: Creating `/rooms/ROOM-1/members/attackerUid` with `role: "host"` when `rooms/ROOM-1.hostId != attackerUid`.
3. **Shadow Field Injection on Note Create**: Valid note payload plus `{ isOfficial: true }`.
4. **PII Leak Attempt**: Signed-in User B calling `get` on `/users/userA/private/info`.
5. **Non-Member Subcollection Read**: Signed-in User B (not in `/rooms/ROOM-1/members`) listing `/rooms/ROOM-1/messages`.
6. **Oversized ID Poisoning**: Creating `/rooms/ROOM-1/notes/<1500-char-id>`.
7. **Timestamp Forgery**: Creating a message with `createdAt: "2020-01-01T00:00:00Z"` instead of `request.time`.
8. **Immutable Field Tampering**: Updating a `StudyNote` with `affectedKeys` including `authorId` or `createdAt`.
9. **Value Type Poisoning**: Updating `StudyTask.completed` to `"yes"` (string instead of boolean).
10. **Blanket User List Scraping**: Calling `list` on `/users` without `where('uid', '==', auth.uid)`.
11. **Unverified Email Write**: Creating a room or message with `request.auth.token.email_verified == false`.
12. **Cross-User Session Logging**: User A creating `/users/userB/sessions/s1`.
