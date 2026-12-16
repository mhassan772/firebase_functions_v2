# Reviews Worker: HTTP contract

The contract the Worker, the Flutter app and the admin portal are built against. Users rate and comment on books, podcasts and podcast episodes. Data lives in Cloudflare D1 (`migrations/`); nothing about reviews is stored in Firestore.

## Decisions

Decided on 2026-12-10.

1. **Episode listening.** The server keeps listening time per podcast (`podcast_listeners`), not per episode. An episode review's 10-minute rule and its `listenedSeconds` use the parent podcast's `podcast_listeners` seconds. The episode's position in `episode_progress/{uid}` is not used: it measures where the user is, not how long they listened, and seeking forges it.
2. **Which reviews count in the stars.** A review counts when its status is `published`, `held` or `hidden`, `counted = 1` (no burst pause), and its reviewer is not banned. A `removed` review does not count. So a held or flag-hidden comment's stars count at once; only an admin's removal takes them out. A star-only `PUT` over a removed comment publishes a star-only rating that counts again; the removed text stays gone and the review stays moderated (see `PUT /v1/reviews` step 11). A deleted review left as a tombstone (see `DELETE /v1/reviews`) never counts.
3. **Hidden content.** A book with `is_book_hidden == true`, and a podcast on the deny list or hidden in the app, can still be reviewed if the user can reach it; the app filters them out of lists with `HiddenBooksRepository` and `HiddenPodcastsRepository`.
4. **Off categories.** `offCategories` holds book category guids (`books/{guid}.category_details.category_guid`). Podcasts and episodes have no Mantooq category and are never off by category; use `PUT /admin/items/{id}` for one podcast.
5. **What "reviews off" does.** For an item or category that is off: no new reviews, votes or flags, and read routes return no stats and no comments for it, with `reviewsOff: true`.
6. **Admin roles.** Admin routes allow the role `admin` only, matching the portal's Content Reports area. The allowed roles are the `ADMIN_ROLES` var (a comma list, `"admin"` in both environments), so adding a role needs no code change.
7. **Podcast API token.** The Worker sends the caller's own Firebase ID token to the podcast API on the first review of a podcast or episode. This Worker accepts expired tokens (as get-urls does); the podcast API refuses them after its expiry grace, so a user who cannot reach Google may get `upstream_unavailable` on the first review of a podcast. A service token on the podcast API would remove this and is a change in that repo.
8. **Server switches at launch.** The migration seeds `posting_enabled` and `reading_enabled` as `false`. The owner turns them on in the portal; the app's Remote Config switches remain the rollout control.

## Basics

| | |
|---|---|
| Production | `https://reviews.good-storage.click` |
| Staging | `https://reviews-staging.good-storage.click` (own database) |
| Relay | The `reviewsRelay` Firebase function forwards the same paths, headers and bodies when the app cannot reach the Worker. Its URL comes from Remote Config. |
| Bodies | JSON, `Content-Type: application/json`, at most 16 KiB. |
| Field names | camelCase. |
| Times | Integer milliseconds since the epoch, UTC. |
| Ids | Strings. |
| Caching | `Cache-Control: no-store` on every response except `GET /v1/summary`. |

### Headers the app sends

| Header | When | Notes |
|---|---|---|
| `Authorization: Bearer <Firebase ID token>` | Every public and admin route | On public routes an expired token is accepted, as in get-urls, while the account is not deleted, disabled or revoked. Admin routes refuse a token more than 60 seconds past its expiry. |
| `X-Firebase-AppCheck: <token>` | Every write | Optional. Missing or invalid never refuses a request; a review comment written without a valid token is held with `holdReason: "app_check"`. |

### Item ids

| `itemType` | `itemId` | `parentId` | How the Worker checks it |
|---|---|---|---|
| `book` | The book guid, the id of `books/{guid}` in Firestore, as in `book_listeners/{uid}_{bookGuid}`. | Never sent. | 1–128 characters; no `/`, whitespace or control characters; does not start with `p-`, `e-` or `podcast-`; not `backfill`, `.`, `..` or of the form `__…__` (Firestore refuses those ids). On the first review, `books/{guid}` must exist. Converted and file books are not in `books`, so they get `item_not_found`. |
| `podcast` | `p-<feedId>`, the Podcast Index feed id, as in `podcast_listeners/{uid}_{podcastId}`. Example `p-920666`. | Never sent. | Matches `^p-[1-9][0-9]{0,15}$`. On the first review, `GET /v1/podcasts/{feedId}` on the podcast API must answer 200. |
| `episode` | `e-<episodeId>`, the Podcast Index episode id, as the app stores it in `episode_progress`. Example `e-63063500232`. | Required: the podcast id, `p-<feedId>`. | Matches `^e-[1-9][0-9]{0,17}$`. On the first review, `GET /v1/episodes/{episodeId}` must answer 200 and its `episode.feedId` must equal the parent's feed id. |

The type is checked against the id's shape on every request (`invalid_item_id`). After the first review, the stored `items` row is the authority: a later request with another `itemType` or `parentId` gets `type_mismatch`.

### Levels

`level` is 0–7, worked out by the Worker from `listener_totals/{uid}.totalSeconds` with the app's thresholds in minutes: `[0, 480, 960, 2400, 6000, 18000, 42000, 90000]` (`milestone_thresholds.dart`). The level is the highest index whose threshold is at most `totalSeconds / 60`. It is stored per reviewer, refreshed on every review write, and on `GET /v1/me` when older than `LEVEL_REFRESH_DAYS`. The listening total itself is never returned.

### Who may write: the gate

| Rule | Applies to | Source |
|---|---|---|
| Not a guest | `GET /v1/me` and every write | Token's `firebase.sign_in_provider` is not `anonymous` |
| Account in force | Every write | Identity Toolkit `accounts:lookup`: exists, not disabled, token issued after `validSince` |
| Total gate: premium, or `totalSeconds >= GATE_TOTAL_SECONDS` (10 h) | `PUT /v1/reviews`, `PUT /v1/votes`, `POST /v1/flags` | `subscription_master/{uid}`, `listener_totals/{uid}` |
| Item gate: `>= GATE_ITEM_SECONDS` (10 min) on the item | `PUT /v1/reviews` only | `book_listeners` or `podcast_listeners` (for an episode, its podcast's) |

## Shared shapes

### `switches` and `config`

Every response of every public route, including error responses, has a top-level `switches`. `GET /v1/summary` and `GET /v1/me` also return `config`, the tunable numbers, so the app's local checks match the server's.

```json
{
  "switches": { "posting": true, "reading": true, "holdMode": "off" },
  "config": {
    "gateTotalSeconds": 36000,
    "gateItemSeconds": 600,
    "maxCommentChars": 1000,
    "maxNameChars": 30,
    "nameChangeDays": 30,
    "minRatingsForAverage": 5,
    "dailyComments": 10,
    "dailyVotes": 100,
    "dailyFlags": 20
  }
}
```

| Field | Type | Meaning |
|---|---|---|
| `switches.posting` | bool | False: every write that needs it gets `posting_off`. The app hides write controls. |
| `switches.reading` | bool | False: read routes return 200 with empty data. The app hides the reviews sections. |
| `switches.holdMode` | `"off"` \| `"first"` \| `"all"` | Whether new comments wait for an admin. The app tells the writer before posting. |

### Stats

```json
{
  "stars": [1, 0, 2, 5, 10],
  "ratingCount": 18,
  "average": 4.28,
  "narration": { "average": 4.5, "count": 7 },
  "commentCount": 9
}
```

| Field | Type | Meaning |
|---|---|---|
| `stars` | int[5] | Counts of 1, 2, 3, 4 and 5 stars. |
| `ratingCount` | int | Sum of `stars`. |
| `average` | number \| null | Two decimals; null when `ratingCount < minRatingsForAverage`. |
| `narration` | object | Books only, omitted otherwise. `average` is null when `count < minRatingsForAverage`. |
| `commentCount` | int | Published comments on this item (for a podcast, not its episodes'). |

Which reviews count: see decision 2.

### Comment

The same shape wherever a comment appears. Public routes return only `published` comments with non-empty text, from reviewers who are not banned. Star-only ratings are counted in stats but never listed.

```json
{
  "itemId": "e-63063500232",
  "itemType": "episode",
  "parentId": "p-920666",
  "reviewerId": "r_6f1c2a9e4b7d40a1",
  "name": "أبو عمر",
  "level": 4,
  "rating": 5,
  "comment": "حلقة نافعة جدًا",
  "listenedSeconds": 5400,
  "finished": false,
  "helpfulCount": 3,
  "createdAt": 1765400000000,
  "updatedAt": 1765400000000,
  "edited": false
}
```

| Field | Type | Meaning |
|---|---|---|
| `itemId`, `itemType` | string | See Item ids. |
| `parentId` | string | Episodes only; omitted otherwise. |
| `reviewerId` | string | Public, random, stable. Never the Firebase uid. |
| `name` | string \| null | Null when the reviewer has no name or their name is held; the app shows «مستمع». |
| `level` | int | 0–7. Omitted when the reviewer hid it or it is unknown; the app then shows the name alone. |
| `rating` | int | 1–5. |
| `narrationRating` | int | Books only, 1–5; omitted when not given. |
| `comment` | string | As written; the Worker only trims it. |
| `listenedSeconds` | int | The reviewer's listening on the item at their last write (for an episode, on its podcast). |
| `finished` | bool | Books only can be true: the book is in the reviewer's finished list. |
| `helpfulCount` | int | Helpful votes. |
| `createdAt`, `updatedAt` | int | Milliseconds. A comment added to a star-only rating restarts `createdAt` (and its place among the newest), so a first comment is not `edited`. |
| `edited` | bool | `updatedAt > createdAt`. |

Context fields added by some routes:

| Field | Added by | Type |
|---|---|---|
| `episode` | `GET /v1/items/{podcastId}` on comments of its episodes | `{ "itemId": string, "title": string \| null }` |
| `item` | `GET /v1/latest`, `GET /v1/me` | `{ "title": string \| null, "image": string \| null }` |
| `publishedAt` | `GET /v1/latest` | int: milliseconds; when the comment was published, the time the list is ordered by. Later than `createdAt` for a comment an admin published after holding it. |
| `hasOtherReviews` | `GET /v1/latest` | bool: the item has a published comment besides this one. For a podcast this includes its episodes' comments, except episodes with reviews off, as on the podcast's page. |

### Own review

`GET /v1/me` and `PUT /v1/reviews` return the caller's own reviews in every status: the Comment shape plus these fields. `comment` is omitted for a star-only rating.

| Field | Type | Meaning |
|---|---|---|
| `status` | `"published"` \| `"held"` \| `"hidden"` \| `"removed"` | Held: waits for an admin. Hidden: flagged by users, waits for an admin. Removed: an admin removed it. |
| `holdReason` | string | Present when held or hidden. Held: `hold_all`, `first_comment`, `word_list`, `app_check`, `burst`, `reedit`. Hidden: `flags`. |
| `removedReason` | string \| null | Present when removed: `abuse`, `spam`, `off_topic`, `personal_info`, `other`, or null. |

`reedit`: the writer changed the text of a hidden or removed comment; it waits for an admin instead of being published again.

### Reviewer (own)

```json
{
  "reviewerId": "r_6f1c2a9e4b7d40a1",
  "name": "أبو عمر",
  "pendingName": null,
  "nameStatus": "published",
  "nameChangedAt": 1765300000000,
  "level": 4,
  "showLevel": true,
  "termsAcceptedAt": 1765300000000,
  "banned": false
}
```

| Field | Type | Meaning |
|---|---|---|
| `name` | string \| null | The approved name. Shown publicly unless `nameStatus` is `held`. |
| `pendingName` | string \| null | Set while `nameStatus` is `held`. |
| `nameStatus` | `"none"` \| `"published"` \| `"held"` \| `"rejected"` | `rejected`: an admin refused the last name asked for; `name` is the earlier approved name, if any. |
| `nameChangedAt` | int \| null | When a name was last asked for. The next change is allowed `nameChangeDays` later. |
| `level`, `showLevel` | int, bool | See Levels. |
| `termsAcceptedAt` | int \| null | Null until `POST /v1/me/terms`. |
| `banned` | bool | Banned reviewers cannot write; their reviews are not shown or counted. |

## Public routes

All public routes need `Authorization`. A missing, malformed or unverifiable token gets `unauthenticated`.

### `GET /v1/summary`

Anonymous users allowed. Star counts for every rated book and for the 2,000 podcasts with the most counted ratings (ties: the most recently updated), for the badges on cards; podcasts come from an open catalogue, so they are capped and books are not. A podcast past the cap gets its stats from `GET /v1/items`. Episodes are not included. `Cache-Control: private, max-age=3600`.

```json
{
  "switches": { "posting": true, "reading": true, "holdMode": "off" },
  "config": { "...": "see switches and config" },
  "generatedAt": 1765400000000,
  "items": {
    "9b3a1c22-5e0f-4d5b-8a61-2f0c9d7e1a44": [0, 0, 1, 3, 12],
    "p-920666": [1, 0, 0, 2, 4]
  }
}
```

`items` maps `itemId` to the five star counts. Items with no counted rating, with reviews off, or in an off category are left out. Reading off: `items` is `{}`.

Errors: `unauthenticated`, `method_not_allowed`, `internal`.

### `GET /v1/items/{itemId}`

Anonymous users allowed. One item's stats and one page of its comments.

| Query | Type | Default | Meaning |
|---|---|---|---|
| `type` | `book` \| `podcast` \| `episode` | required | Must match the id's shape. |
| `sort` | `newest` \| `helpful` \| `stars_high` \| `stars_low` | `newest` | `helpful`: most votes first, ties newest first. `stars_high`: highest rating first, ties newest first. `stars_low`: lowest rating first, ties oldest first (each order is one index read in one direction). |
| `stars` | 1–5 | none | Only comments with this rating. |
| `cursor` | string | none | `nextCursor` of the previous page. Opaque; valid only with the same `sort` and `stars`. |
| `limit` | 1–50 | 20 | Comments per page. |

```json
{
  "switches": { "posting": true, "reading": true, "holdMode": "off" },
  "item": { "itemId": "p-920666", "itemType": "podcast", "title": "…", "image": "https://…", "reviewsOff": false },
  "stats": { "stars": [1, 0, 0, 2, 4], "ratingCount": 7, "average": 4.14, "commentCount": 3 },
  "comments": [ { "...": "Comment; episode comments add episode" } ],
  "nextCursor": "eyJ0IjoxNzY1…",
  "episodes": [
    { "itemId": "e-63063500232", "title": "…", "image": "https://…", "stats": { "...": "Stats" } }
  ]
}
```

| Field | Notes |
|---|---|
| `item` | Null when nobody has reviewed the item yet (the Worker has not looked up its title). `parentId` is added for an episode. |
| `stats` | Zero counts when there are none. |
| `comments` | For a podcast: its own comments and its episodes' comments together, each episode comment carrying `episode`. For a book or an episode: its own. |
| `nextCursor` | Null on the last page. A page may hold fewer than `limit` comments while `nextCursor` is not null; page on `nextCursor`, never on page size. |
| `episodes` | Podcasts only, and only on the first page (no `cursor`): the podcast's episodes with at least one counted rating, most ratings first, at most 50. Omitted otherwise. |

Reading off, or reviews off for the item (decision 5): `stats` null, `comments` `[]`, `nextCursor` null, `episodes` omitted; `item.reviewsOff` true when the item or its category is off.

Errors: `unauthenticated`, `invalid_request` (bad `type`, `sort`, `stars`, `limit`), `invalid_item_id`, `bad_cursor`, `method_not_allowed`, `internal`.

### `GET /v1/latest`

Anonymous users allowed. The newest published comments, one per item: each item appears once, with its newest comment, ordered by that comment's `publishedAt`.

One reviewer has at most 2 comments on each page: their third and later items are skipped, so one prolific reviewer cannot fill the list. The count starts again on every page, so the next page may show two more of theirs; paging needs nothing but the cursor. When two comments on an item share the newest time and the first is by a reviewer already at 2, the other is shown.

| Query | Type | Default | Meaning |
|---|---|---|---|
| `type` | `book` \| `podcast` | both | `podcast` includes episodes. |
| `cursor` | string | none | Opaque; valid only with the same `type`. |
| `limit` | 1–50 | 20 | |

```json
{
  "switches": { "posting": true, "reading": true, "holdMode": "off" },
  "comments": [ { "...": "Comment", "item": { "title": "…", "image": "https://…" } } ],
  "nextCursor": null
}
```

Reading off: `comments` `[]`.

A page may hold fewer than `limit` comments while `nextCursor` is not null: an item is skipped when its reviews are off, its newest comment just left, or its reviewer already has 2 comments on the page, and one request reads at most 200 items. Page on `nextCursor`, never on page size. The cursor is the last item read, shown or skipped, so a skipped item never comes back on a later page and none is missed. `nextCursor` is null only when no items are left.

Errors: `unauthenticated`, `invalid_request`, `bad_cursor`, `method_not_allowed`, `internal`.

### `GET /v1/me`

Signed-in users only. Everything the app mirrors locally. Creates the caller's reviewer row (and `reviewerId`) on first call. Returned whatever the switches say.

```json
{
  "switches": { "posting": true, "reading": true, "holdMode": "off" },
  "config": { "...": "see switches and config" },
  "reviewer": { "...": "Reviewer (own)" },
  "gate": { "passes": true, "premium": false },
  "reviews": [ { "...": "Own review, with item" } ],
  "votes": [ { "itemId": "9b3a1c22-…", "reviewerId": "r_0a9d…" } ],
  "blocks": [ { "reviewerId": "r_51be…", "name": "أبو عمر" } ]
}
```

| Field | Mirrors into | Key |
|---|---|---|
| `reviews` | `my_reviews` | `itemId` |
| `votes` | `my_review_votes` | `itemId` + `reviewerId` |
| `blocks` | `my_review_blocks` (`reviewerId`, and a nullable `name`) | `reviewerId` |

Caps: `reviews` holds the 2,000 most recently updated reviews; `votes` the 2,000 most recent votes on comments that are still published; `blocks` the 1,000 most recent blocks; each newest first. Each block's `name` is exactly the name the public sees beside that reviewer's comments now: their approved name, or null when they have none, when it is held or rejected, or when the reviewer no longer exists. Within the caps each list is complete, so the app replaces its table with it. A deleted review is never listed, whatever is kept of it internally. `gate.passes` is the total gate only (premium or enough total listening); the item gate is decided per write. `gate.premium` is the subscription state the Worker read.

Errors: `unauthenticated`, `guest_not_allowed`, `upstream_unavailable`, `method_not_allowed`, `internal`.

### `PUT /v1/reviews/{itemId}`

Create or replace the caller's review of an item. Full replacement: an omitted, null or blank `comment` or `narrationRating` is removed.

```json
{ "itemType": "book", "rating": 5, "narrationRating": 4, "comment": "كتاب رائع" }
```

| Field | Type | Rule |
|---|---|---|
| `itemType` | `book` \| `podcast` \| `episode` | Required. |
| `parentId` | string | Required for an episode. For a book or podcast it may be absent or null; a non-null value is refused (`invalid_request`). |
| `rating` | int | Required, 1–5. |
| `narrationRating` | int \| null | Books only, 1–5. |
| `comment` | string \| null | Trimmed; at most `maxCommentChars` characters (Unicode code points). |

Response 200:

```json
{
  "switches": { "posting": true, "reading": true, "holdMode": "first" },
  "review": { "...": "Own review", "status": "held", "holdReason": "first_comment" },
  "stats": { "...": "Stats of the item after this write" }
}
```

What happens, in order. The first failing step decides the error.

1. Posting off: `posting_off`.
2. Token: `unauthenticated`; anonymous: `guest_not_allowed`.
3. Body and id: `invalid_request`, `invalid_item_id`, `too_long`.
4. Account lookup: `unauthenticated` when deleted, disabled or revoked.
5. Banned: `banned`. A comment without accepted terms: `terms_required` (a star-only rating needs no terms).
6. Item: reviews off for it, its parent podcast or its category: `reviews_off_for_item`. Stored type or parent differs: `type_mismatch`.
7. Total gate: `not_enough_listening_total`. Item gate: `not_enough_listening_item`.
8. Daily limit, for a write whose comment text is new or changed: `daily_limit`.
9. First review of the item: look it up (see Upstream lookups) and store its title, image and category: `item_not_found`, `parent_mismatch`, `upstream_unavailable`.
10. Text rules on a cleaned copy of the comment (see Text rules): links `text_refused_link`; phone numbers or emails `text_refused_contact`.
11. Status. A star-only rating is always `published`, also over a removed comment: the removed text is gone, the rating counts, and the review stays moderated. A comment whose text did not change keeps its status, hold and removal reason, `restoredByAdmin` and flags exactly as they are stored when the write lands, so an admin action or a flag hide made during the request is never undone. Otherwise it is `held` with the first reason that applies: `word_list` (a word-list hit), `reedit` (an admin removed this review's comment or flags hid it, and no admin has published or restored it since; this survives deleting the review and posting again), `hold_all` (hold mode `all`), `first_comment` (hold mode `first` and the reviewer has no published comment), `app_check` (no valid App Check token), `burst` (the item's burst pause is on); else `published`.
    New or changed text also resets `restoredByAdmin` to false and the flag count to 0, and drops the flags on the old text; the flaggers' `rejectedFlags` are not touched.
12. Write the review, the reviewer's level and the item's stats in one atomic batch; the response is the review as stored after it. During a burst pause the rating is stored with `counted = 0` and does not reach the stats until an admin releases the item.

Errors: `posting_off`, `unauthenticated`, `guest_not_allowed`, `invalid_request`, `invalid_item_id`, `too_long`, `banned`, `terms_required`, `reviews_off_for_item`, `type_mismatch`, `not_enough_listening_total`, `not_enough_listening_item`, `daily_limit`, `item_not_found`, `parent_mismatch`, `text_refused_link`, `text_refused_contact`, `upstream_unavailable`, `payload_too_large`, `method_not_allowed`, `internal`.

### `DELETE /v1/reviews/{itemId}`

Deletes the caller's review with its votes and flags, and recomputes the item's stats. Allowed when posting is off and when banned. Idempotent.

When the review is held, hidden or removed, or was ever moderated (removed by an admin or hidden by flags, and not since published or restored), the Worker keeps an internal tombstone in its place: no text, never counted, never returned by any route. To the writer it is gone: `GET /v1/me` does not list it and a second `DELETE` answers `deleted: false`. A comment written straight over the tombstone is held with `reedit`. A later star-only rating is published, counts, and takes the tombstone's place; a comment after that is held with `reedit` only when the review was moderated (removed by an admin or hidden by flags, and not since published or restored), and otherwise follows the usual status rules. Account deletion removes tombstones too. No response ever carries a `deleted` status.

Query: `type` (required, as in `GET /v1/items`).

```json
{ "switches": { "...": "" }, "deleted": true, "stats": { "...": "Stats" } }
```

`deleted` is false when there was no review.

Errors: `unauthenticated`, `guest_not_allowed`, `invalid_request`, `invalid_item_id`, `method_not_allowed`, `internal`.

### `PUT /v1/votes/{itemId}/{reviewerId}` and `DELETE` on the same path

Adds or removes the caller's helpful vote on one comment. `itemId` is the comment's own item (an episode id for an episode comment). No body. Idempotent: a second PUT changes nothing and is not counted against the daily limit.

```json
{ "switches": { "...": "" }, "itemId": "9b3a1c22-…", "reviewerId": "r_0a9d…", "voted": true, "helpfulCount": 4 }
```

PUT checks, in order: `posting_off`, `reading_off`, `unauthenticated`, `guest_not_allowed`, `banned`, `not_found` (no published comment there), `own_review`, `reviews_off_for_item`, `not_enough_listening_total`, `daily_limit`. DELETE needs only a signed-in user and is always allowed.

Errors: the list above, plus `invalid_item_id`, `upstream_unavailable`, `method_not_allowed`, `internal`.

### `POST /v1/flags`

Flags one comment. One flag per user per comment; a repeat answers 200 and changes nothing.

```json
{ "itemId": "9b3a1c22-…", "reviewerId": "r_0a9d…", "reason": "abuse" }
```

`reason`: `abuse`, `spam`, `off_topic`, `personal_info`, `other`.

```json
{ "switches": { "...": "" }, "flagged": true }
```

A flag counts unless the flagger's `rejected_flags` has reached `REJECTED_FLAGS_LIMIT`. At `FLAG_HIDE_COUNT` counted flags a published comment becomes `hidden`, unless an admin restored it before. The response never says how many flags a comment has.

Checks, in order: `posting_off`, `reading_off`, `unauthenticated`, `guest_not_allowed`, `invalid_request`, `banned`, `not_found`, `own_review`, `reviews_off_for_item` (the item, its parent podcast or its category is off, as for votes), `not_enough_listening_total`, `daily_limit`.

Errors: the list above, plus `invalid_item_id`, `upstream_unavailable`, `payload_too_large`, `method_not_allowed`, `internal`.

### `PUT /v1/blocks/{reviewerId}` and `DELETE` on the same path

Blocks or unblocks a reviewer for the caller. No body. Always allowed, whatever the switches. Idempotent. The Worker does not filter blocked reviewers out of public reads; the app does, from `my_review_blocks`.

PUT:

```json
{ "switches": { "...": "" }, "reviewerId": "r_51be…", "blocked": true, "reviewer": { "reviewerId": "r_51be…", "name": "أبو عمر" } }
```

`reviewer` is the same object `GET /v1/me` lists in `blocks`, so the app can show the name at once. DELETE:

```json
{ "switches": { "...": "" }, "reviewerId": "r_51be…", "blocked": false }
```

Errors: `unauthenticated`, `guest_not_allowed`, `not_found` (PUT: no such reviewer), `invalid_request` (blocking oneself), `method_not_allowed`, `internal`.

### `PUT /v1/me/name`

```json
{ "name": "أبو عمر" }
```

`name` null or blank clears the name at any time. Otherwise, in order: `posting_off`, `unauthenticated`, `guest_not_allowed`, `banned`, `terms_required`, `name_too_soon` (a name was asked for less than `nameChangeDays` ago; a rejected name does not count), `too_long` (over `maxNameChars`), `text_refused_link`, `text_refused_contact`. A name that passes is published at once unless hold mode is `all`, a word-list entry matches, or the cleaned name contains a cleaned reserved name; then `nameStatus` is `held`, the name waits in `pendingName`, and the public sees «مستمع» until an admin decides.

Response: `{ "switches": {…}, "reviewer": Reviewer (own) }`.

Errors: the list above, plus `invalid_request`, `method_not_allowed`, `internal`.

### `POST /v1/me/terms`

Records that the caller accepted the review terms. Body `{}`. Repeats keep the first time. Allowed whatever the switches.

Response: `{ "switches": {…}, "reviewer": Reviewer (own) }`. Errors: `unauthenticated`, `guest_not_allowed`, `method_not_allowed`, `internal`.

### `PUT /v1/me/show-level`

```json
{ "show": false }
```

Takes effect on all of the caller's comments at once. Allowed whatever the switches.

Response: `{ "switches": {…}, "reviewer": Reviewer (own) }`. Errors: `unauthenticated`, `guest_not_allowed`, `invalid_request`, `method_not_allowed`, `internal`.

## Text rules

The Worker checks a cleaned copy and stores what the user wrote, trimmed. Cleaning: remove tashkeel, tatweel and zero-width characters; unify alef, ya and ta marbuta forms; convert Arabic-Indic digits; cut a letter repeated three or more times to two (so `رااائع` matches `راائع`, and a doubled letter such as `oo` stays); lower-case Latin letters.

Refusals are hard blocks, so each rule is drawn to catch the usual evasions while letting ordinary review text through.

**Links** (`text_refused_link`). Before checking, these count as a dot: `.` with spaces on both sides, `(.)`, `[.]`, `[dot]`, `(dot)`, the words `dot`, `نقطه` and `دوت` standing alone between two Latin tokens, and `。` `｡` `．`; letters typed one by one with spaces (`w w w . x . c o m`) are joined. Then a link is:

- a URL scheme (`https://`, `hxxp://`) or `www.`;
- `label.suffix` where the suffix is one of `com`, `net`, `org`, `me`, `io`, `co`, `info`, `link`, `ly`, `app`, `tv`, `xyz`, `site`, `online`, `store`, `shop`, `live`, `cc`, `gg` and a few more generic ones (`biz`, `dev`, `page`, `blog`, `club`, `top`, `edu`, `gov`, `fm`, `ai`, `ws`), or the Arabic-script `كوم`, `نت`, `اورج`: always (`t.me/x`, `wa.me/…`, `example.co.uk`);
- `label.xx` with a two-letter country suffix (such as `eg`, `sa`, `be`, `gl`, `in`): only with a `/path` after it, or when the label has at least 3 letters, the token has no apostrophe, and the letter after the dot is not a capital starting a sentence. So `youtu.be`, `goo.gl/x` and `mysite.eg` are refused; `Dr.Sa'ad`, `mr.in` and `great book.My favourite` are not.

An email address is refused as a contact, not as a link.

**Contacts** (`text_refused_contact`). An email address; or 8 or more digits in one run once separators between them are removed (spaces, `-`, `.`, `/`, `,`, `،`, brackets, `_`, dashes), counting a Latin `o` touching digits as `0`. Not refused: two year-like numbers together (each 1300–1500 or 1900–2100, such as `1445-1446` or `2024 2025`), and a number of 10 or 13 digits after `isbn` or `ردمك`. Anything else with 8 or more digits is refused, `page 12345678` included.

**Reserved names** hold a name; they never refuse it. Both the name and each reserved name are compared on a stricter fold than the word list's: every repeated letter cut to one; spaces, punctuation and digits between letters removed; Persian and Urdu letter forms folded to Arabic (ک گ ی ں ۆ ۇ ڤ پ چ ھ ہ); Cyrillic and Greek look-alikes folded to Latin; and leet digits inside Latin words read as letters (0 o, 1 i, 3 e, 4 a, 5 s, 7 t). So `م ن ط و ق`, `mant00q` and `admіn` (Cyrillic і) match. The word list keeps the gentler cleaning above.

A word-list hit (a whole cleaned word, or a cleaned phrase, from `words` with `kind = 'word'`) holds the comment or name; it is never refused. The app may run the same checks first for a quicker message; the Worker decides.

## Admin routes

For the portal. `Authorization: Bearer <Firebase ID token>`, not expired (60 seconds of grace; app routes accept expired tokens, the portal always sends a fresh one), of a non-anonymous user whose account is in force (not deleted, disabled or revoked; otherwise `unauthenticated`) and whose `users_adminv2/{uid}` document has `active == true` and a role listed in the `ADMIN_ROLES` var, which is `admin` only (decision 6). Roles are read as the portal reads them: a `roles` array decides alone; without one, the `role` string. Anyone else gets `forbidden`. Every action writes one `admin_log` row with the admin's uid.

CORS: requests from `https://d3qwy1twl6zl5o.cloudfront.net` (the portal), `http://localhost:5173` and `http://localhost:5174` (the `ADMIN_ORIGINS` var) get `Access-Control-Allow-Origin` for their origin, `Vary: Origin`, `Access-Control-Allow-Methods: GET, PUT, POST, DELETE, OPTIONS`, `Access-Control-Allow-Headers: Authorization, Content-Type` and `Access-Control-Max-Age: 86400`. `OPTIONS` on any path answers 204, with those headers only for an allowed origin. Public routes send no CORS headers.

Admin responses have no `switches`.

### Moderation object

```json
{
  "itemId": "9b3a1c22-…",
  "itemType": "book",
  "parentId": null,
  "item": { "title": "…", "image": "https://…", "reviewsOff": false },
  "reviewer": {
    "reviewerId": "r_0a9d…",
    "name": "أبو عمر",
    "pendingName": null,
    "nameStatus": "published",
    "level": 4,
    "showLevel": true,
    "banned": false,
    "rejectedFlags": 0
  },
  "rating": 2,
  "narrationRating": null,
  "comment": "…",
  "status": "hidden",
  "holdReason": "flags",
  "removedReason": null,
  "flagCount": 3,
  "flagReasons": { "abuse": 2, "spam": 1 },
  "helpfulCount": 0,
  "listenedSeconds": 1200,
  "finished": false,
  "restoredByAdmin": false,
  "counted": true,
  "createdAt": 1765400000000,
  "updatedAt": 1765400000000,
  "publishedAt": 1765400000000
}
```

Nullable here: `parentId`, `item.title`, `item.image`, `reviewer.name`, `reviewer.pendingName`, `narrationRating`, `comment` (star-only), `holdReason`, `removedReason`, `publishedAt`. `flagReasons` counts every flag, counted or not, that has no outcome yet. No Firebase uid appears. `reviewer.level` (0–7) is always present for admins, even when the reviewer hid it publicly; `reviewer.showLevel` says whether they did.

### Reviewer object (admin)

The `reviewer` above plus `nameChangedAt` (int \| null), `termsAcceptedAt` (int \| null), `bannedAt` (int \| null), `createdAt` (int) and `reviewCount` (int).

### `GET /admin/counts`

For the menu badge: `{ "held": 4, "hidden": 1, "names": 2, "bursts": 0 }`.

### `GET /admin/queue`

| Query | Values | Lists |
|---|---|---|
| `tab` | `held` | Held comments, oldest first. |
| | `hidden` | Hidden comments, oldest first. |
| | `names` | Reviewers with a held name, oldest first. Items are Reviewer objects (admin). |
| | `recent` | Published comments, newest first. |
| | `bursts` | Items under a burst pause: `{ "itemId", "itemType", "parentId", "title", "image", "pausedAt", "uncountedRatings", "heldComments" }`. |
| | `banned` | Banned reviewers, newest ban first. Items are Reviewer objects (admin). |
| `cursor` | string | Opaque, from `nextCursor`. |
| `limit` | 1–100, default 50 | |

The `held`, `hidden` and `recent` tabs list only reviews with comment text: a star-only rating is never held or hidden, and `recent` is for reading comments.

```json
{ "tab": "held", "items": [ { "...": "Moderation object" } ], "nextCursor": null, "counts": { "held": 4, "hidden": 1, "names": 2, "bursts": 0 } }
```

### `GET /admin/reviewers/{reviewerId}`

`{ "reviewer": Reviewer object (admin), "reviews": [Moderation object, newest first, at most 100] }`.

### `POST /admin/reviews/{itemId}/{reviewerId}`

```json
{ "action": "remove", "reason": "abuse" }
```

| `action` | Allowed from | Effect |
|---|---|---|
| `publish` | `held` | `published`, `publishedAt` now, and the review is no longer moderated. A `burst` hold is published but its rating is still uncounted until the item is released. |
| `remove` | `held`, `published`, `hidden` | `removed` with `reason` (`abuse`, `spam`, `off_topic`, `personal_info`, `other`; absent or null stores no reason). Open flags become `upheld`. Its rating leaves the stats. The review stays moderated: later new text from its writer is held with `reedit`, even after deleting and posting again. |
| `restore` | `hidden`, `removed`, `published` | `published`, `restoredByAdmin` true, so flags cannot hide this text again (new text from the writer clears it), and the review is no longer moderated. Open flags become `rejected`, and each flagger's `rejectedFlags` goes up by one. |

A review its writer deleted after moderation is internal (a tombstone): actions on it answer `not_found`, and it is in no tab, count or reviewer page.

Response: `{ "review": Moderation object }`, with the item's stats recomputed in the same batch.

### `POST /admin/reviewers/{reviewerId}`

```json
{ "action": "ban" }
```

| `action` | Effect |
|---|---|
| `ban` | `banned` true. Their reviews leave public reads and the stats of every item they reviewed. |
| `unban` | Undoes `ban`. |
| `approve_name` | Only when `nameStatus` is `held`: `name` becomes `pendingName`, `nameStatus` `published`. |
| `reject_name` | Only when `nameStatus` is `held`: `pendingName` cleared, `nameStatus` `rejected`, and `nameChangedAt` cleared so the reviewer may ask again at once. |

Response: `{ "reviewer": Reviewer object (admin) }`.

### `GET /admin/settings` and `PUT /admin/settings`

PUT body, every field optional:

```json
{ "postingEnabled": true, "readingEnabled": true, "holdMode": "first", "offCategories": ["<book category guid>"] }
```

Response to both:

```json
{
  "settings": { "postingEnabled": true, "readingEnabled": true, "holdMode": "first", "offCategories": [] },
  "config": { "...": "the public config, plus flagHideCount, rejectedFlagsLimit, levelRefreshDays, burstMinRatings, burstFactor, burstBaselineDays" }
}
```

`offCategories`: at most 200 strings of 1–128 characters. Changing `holdMode` never publishes what is already held.

### `GET /admin/words` and `PUT /admin/words`

PUT body; both lists optional:

```json
{ "add": [ { "word": "…", "kind": "word" }, { "word": "منطوق", "kind": "reserved_name" } ], "remove": [ { "word": "…", "kind": "word" } ] }
```

Words are stored cleaned (see Text rules); 1–60 characters after cleaning; at most 500 entries per request. Removing an absent entry is not an error. Existing reviews and names are not re-checked.

Response to both: `{ "words": [ { "word": string, "kind": "word" | "reserved_name", "addedBy": string (admin uid), "addedAt": int } ] }`, sorted by kind, then word.

### `PUT /admin/items/{itemId}`

```json
{ "itemType": "podcast", "parentId": null, "reviewsOff": true, "releaseBurst": false }
```

`itemType` is required, and `parentId` for an episode. For a book or podcast `parentId` may be absent or null; only a non-null value is refused (`invalid_request`). They must match a stored item (`type_mismatch`). An item nobody has reviewed is created with no title. `reviewsOff` switches reviews off or on for the item (for a podcast, also for its episodes). `releaseBurst: true` ends the burst pause: its uncounted ratings are counted and the stats recomputed; its `burst`-held comments stay held for the admin to decide.

Response: `{ "item": { "itemId", "itemType", "parentId", "title", "image", "reviewsOff", "burstPausedAt" }, "stats": Stats }`.

### Admin errors

`unauthenticated`, `forbidden`, `invalid_request`, `invalid_item_id`, `type_mismatch`, `not_found`, `invalid_state` (an action not allowed from the current status), `upstream_unavailable` (the admin's `users_adminv2` document, account state or token keys could not be read; safe to retry), `payload_too_large`, `method_not_allowed`, `internal`.

## Service route

### `DELETE /service/users/{uid}`

Called only by the account-deletion function. Header `X-Service-Key`, compared in constant time with the secret `SERVICE_KEY`. No Firebase token.

Deletes the user's reviews, tombstones included (with the votes and flags on them), the votes and flags they cast (lowering the vote counts they added), their blocks, other users' blocks of their reviewer id, their daily counts and their reviewer row; then recomputes the stats of every item touched, in atomic batches. Idempotent: a second call finds nothing and answers 200.

```json
{ "deleted": { "reviews": 3, "votes": 12, "flags": 1, "blocks": 2, "reviewer": 1 } }
```

Errors: `unauthenticated` (no key), `forbidden` (wrong key), `method_not_allowed`, `internal`.

## Errors

Every non-2xx response:

```json
{ "error": { "code": "daily_limit", "message": "Daily comment limit reached.", "details": { "kind": "comment", "limit": 10, "resetsAt": 1765411200000 } }, "switches": { "...": "" } }
```

`message` is English, for logs; the app maps `code` to its own text. It is a fixed text per case: what an upstream service answered is logged, never returned. `details` is present only where the table says. `switches` is present on public routes.

| Code | HTTP | When | `details` |
|---|---|---|---|
| `invalid_request` | 400 | Body not JSON, a field missing, of the wrong type or out of range, or an unknown query value | `{ "field": string }` |
| `invalid_item_id` | 400 | `itemId` does not fit its type | |
| `bad_cursor` | 400 | Cursor unreadable or from another sort, filter or type | |
| `parent_mismatch` | 400 | An episode's `parentId` is not the podcast the podcast API names | |
| `unauthenticated` | 401 | No token, a bad token, or an account deleted, disabled or revoked; on the service route, no key | |
| `guest_not_allowed` | 403 | Anonymous user on `GET /v1/me` or a write | |
| `posting_off` | 403 | The posting switch is off | |
| `reading_off` | 403 | A vote or flag while the reading switch is off | |
| `banned` | 403 | The caller is banned | |
| `terms_required` | 403 | A comment or name before `POST /v1/me/terms` | |
| `not_enough_listening_total` | 403 | Not premium and total listening under the gate | `{ "requiredSeconds": int }` |
| `not_enough_listening_item` | 403 | Under the item gate on this item | `{ "requiredSeconds": int }` |
| `reviews_off_for_item` | 403 | Reviews are off for the item, its podcast or its category | |
| `forbidden` | 403 | Admin route without an allowed role; service route with a wrong key | |
| `item_not_found` | 404 | The book, podcast or episode does not exist upstream, or Firestore refuses the book id as a document name (HTTP 400) | |
| `not_found` | 404 | No such route, review, published comment or reviewer | |
| `method_not_allowed` | 405 | Method not supported on the path | |
| `type_mismatch` | 409 | `itemType` or `parentId` differs from the stored item | |
| `own_review` | 409 | Voting on or flagging one's own comment | |
| `invalid_state` | 409 | Admin action not allowed from the current status | `{ "status": string }` |
| `payload_too_large` | 413 | Body over 16 KiB | |
| `too_long` | 422 | Comment or name over its limit | `{ "field": "comment" \| "name", "limit": int }` |
| `text_refused_link` | 422 | A link in the comment or name | `{ "field": "comment" \| "name" }` |
| `text_refused_contact` | 422 | A phone number or email in the comment or name | `{ "field": "comment" \| "name" }` |
| `daily_limit` | 429 | Daily comments, votes or flags used up | `{ "kind": "comment" \| "vote" \| "flag", "limit": int, "resetsAt": int }` |
| `name_too_soon` | 429 | Name changed less than `nameChangeDays` ago | `{ "availableAt": int }` |
| `internal` | 500 | Unexpected failure | |
| `upstream_unavailable` | 503 | Firestore, Identity Toolkit or the podcast API failed or timed out; safe to retry | |

Days for `daily_limit` are UTC days; `resetsAt` is the next UTC midnight.

## Upstream lookups

All Firestore reads use the REST API with the `GOOGLE_SERVICE_ACCOUNT` key, through `workers/get-urls/src/google`. Reads for one request go in one `batchGet`.

| What | Document | Read |
|---|---|---|
| Premium | `subscription_master/{uid}` | Premium when `active == true` and `expiresAt` is missing or later than now (the rule get-urls uses). |
| Total listening, level | `listener_totals/{uid}` | `totalSeconds`; missing means 0. |
| Book listening | `book_listeners/{uid}_{bookGuid}` (`/` in the guid replaced by `_`) | `seconds`; missing means 0. |
| Podcast and episode listening | `podcast_listeners/{uid}_{podcastId}`; for an episode, its `parentId` | `seconds`; missing means 0. |
| Finished book | `completed_books_v2/{uid}` and `completed_book/{uid}` | `books[]`: entries `{bookGuid, deleted}` (v2, not deleted) or plain guid strings. |
| Book exists, title, image, category | `books/{guid}` | `name`; `picture_url.thumbnail_url`, else `picture_url.highres_url`; `category_details.category_guid`. |
| Admin role | `users_adminv2/{uid}` | `active`; `roles` array, else `role`. |

Account state on writes: Identity Toolkit `accounts:lookup` (`workers/get-urls/src/google/identityToolkit.ts`).

Podcast API, base URL `PODCAST_API_URL` (`https://podcasts.mantooq.com`, the app's `podcast_api_url` default), header `Authorization: Bearer <the caller's Firebase ID token>`, 5-second timeout. Called only on the first review of a podcast or episode.

| Call | 200 body (fields used) | Use |
|---|---|---|
| `GET /v1/podcasts/{feedId}` | `{ "status": "true", "feed": { "id", "title", "artwork", "image" } }` | Exists; title `feed.title`; image `feed.artwork`, else `feed.image`. |
| `GET /v1/episodes/{episodeId}` | `{ "status": "true", "episode": { "id", "feedId", "title", "image", "feedImage" } }` | Exists; `feedId` must equal the parent's; title `episode.title`; image `episode.image`, else `episode.feedImage`. |

A 404 (including `"reason": "episode_removed"`) gives `item_not_found`. A 401, 429, 5xx, timeout or unreadable body gives `upstream_unavailable`.
