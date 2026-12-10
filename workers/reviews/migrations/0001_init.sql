-- Reviews: the first schema. See ../API.md and the plan's section 3
-- (Mantooq_Mobile docs/ai/plans/26-11-14/reviews-plan.md).
--
-- Conventions: times are integer milliseconds since the epoch (UTC); booleans are INTEGER 0/1;
-- uid is the Firebase uid and never leaves the Worker except on admin routes as the admin's own id.
--
-- Added beyond the plan's table list, and why:
--   reviews.counted         0 while an item's burst pause leaves the rating out of the stats
--                           (plan: "new ratings are left out of the stats until an admin releases
--                           them"). A separate flag because a star-only rating is never held, so
--                           status alone cannot say it.
--   reviews.removed_reason  The reason an admin gave when removing a comment, shown to its writer
--                           (plan stage 6: "the reason when a comment is ... removed").
--   reviews.moderated       1 once an admin removed the comment or flags hid it; only an admin's
--                           publish or restore sets it back to 0. While it is 1, any new comment
--                           text is held, so deleting and posting again cannot undo moderation.
--   reviews.status 'deleted'  A tombstone: the writer deleted a moderated or held review. Its text
--                           is gone and it is never counted or shown; it keeps `moderated`.
--   item_stats.last_comment_at  Time of the newest published comment, so GET /v1/latest can list
--                           one comment per title from one indexed scan of item_stats.
--   items.category_id       The book's Firestore category guid, so off categories apply without
--                           a Firestore read on every request.
--   items.burst_paused_at   Set while the item's burst pause is on; cleared by an admin.
--   items.created_at, updated_at, reviewers.created_at, reviewers.banned_at  Bookkeeping.
--   daily_counts            Per user and UTC day: comments, votes and flags, for the daily limits.
--   item_day_counts         Per item and UTC day: new ratings, for the burst pause's "recent normal".
--   admin_log.id            A row id, for stable paging.
--
-- Indexes from the plan that a primary key already serves are not created twice:
-- flags(item_id, review_uid) is the prefix of the flags primary key.

-- One user's review of one item. A row with comment NULL is a star-only rating.
CREATE TABLE IF NOT EXISTS reviews (
  item_id           TEXT    NOT NULL,
  uid               TEXT    NOT NULL,
  item_type         TEXT    NOT NULL CHECK (item_type IN ('book', 'podcast', 'episode')),
  parent_id         TEXT,
  rating            INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  narration_rating  INTEGER CHECK (narration_rating IS NULL OR narration_rating BETWEEN 1 AND 5),
  comment           TEXT,
  status            TEXT    NOT NULL CHECK (status IN ('published', 'held', 'hidden', 'removed', 'deleted')),
  hold_reason       TEXT,
  removed_reason    TEXT,
  listened_seconds  INTEGER NOT NULL DEFAULT 0,
  finished          INTEGER NOT NULL DEFAULT 0,
  helpful_count     INTEGER NOT NULL DEFAULT 0,
  flag_count        INTEGER NOT NULL DEFAULT 0,
  restored_by_admin INTEGER NOT NULL DEFAULT 0,
  moderated         INTEGER NOT NULL DEFAULT 0,
  counted           INTEGER NOT NULL DEFAULT 1,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  published_at      INTEGER,
  PRIMARY KEY (item_id, uid)
) STRICT;

-- One per comment sort, for one item and for a podcast's episodes (parent_id), so a page reads
-- its rows in order and stops at LIMIT instead of sorting every comment.
CREATE INDEX IF NOT EXISTS reviews_item_status_published ON reviews (item_id, status, published_at);
CREATE INDEX IF NOT EXISTS reviews_item_status_helpful ON reviews (item_id, status, helpful_count, published_at);
CREATE INDEX IF NOT EXISTS reviews_item_status_rating ON reviews (item_id, status, rating, published_at);
CREATE INDEX IF NOT EXISTS reviews_parent_status_published ON reviews (parent_id, status, published_at);
CREATE INDEX IF NOT EXISTS reviews_parent_status_helpful ON reviews (parent_id, status, helpful_count, published_at);
CREATE INDEX IF NOT EXISTS reviews_parent_status_rating ON reviews (parent_id, status, rating, published_at);
CREATE INDEX IF NOT EXISTS reviews_status_published ON reviews (status, published_at);
-- GET /v1/me lists a user's most recent reviews.
CREATE INDEX IF NOT EXISTS reviews_uid ON reviews (uid, updated_at);
-- Held and hidden rows have no useful published_at; the admin queue orders them by updated_at.
CREATE INDEX IF NOT EXISTS reviews_status_updated ON reviews (status, updated_at);

-- One item's numbers, recomputed from reviews in the same batch as every write.
CREATE TABLE IF NOT EXISTS item_stats (
  item_id         TEXT    PRIMARY KEY,
  item_type       TEXT    NOT NULL CHECK (item_type IN ('book', 'podcast', 'episode')),
  parent_id       TEXT,
  stars_1         INTEGER NOT NULL DEFAULT 0,
  stars_2         INTEGER NOT NULL DEFAULT 0,
  stars_3         INTEGER NOT NULL DEFAULT 0,
  stars_4         INTEGER NOT NULL DEFAULT 0,
  stars_5         INTEGER NOT NULL DEFAULT 0,
  narration_sum   INTEGER NOT NULL DEFAULT 0,
  narration_count INTEGER NOT NULL DEFAULT 0,
  comment_count   INTEGER NOT NULL DEFAULT 0,
  last_comment_at INTEGER,
  updated_at      INTEGER NOT NULL
) STRICT;

-- GET /v1/summary reads books and podcasts; the podcast page reads its episodes; /v1/latest
-- reads by newest comment.
CREATE INDEX IF NOT EXISTS item_stats_type ON item_stats (item_type);
-- GET /v1/summary returns only the podcasts with the most ratings; this walks them in that order.
CREATE INDEX IF NOT EXISTS item_stats_rank
  ON item_stats (item_type, (stars_1 + stars_2 + stars_3 + stars_4 + stars_5) DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS item_stats_parent ON item_stats (parent_id);
CREATE INDEX IF NOT EXISTS item_stats_last_comment ON item_stats (last_comment_at);

-- One reviewed item. Title and image come from Firestore or the podcast API, never the app.
CREATE TABLE IF NOT EXISTS items (
  item_id         TEXT    PRIMARY KEY,
  item_type       TEXT    NOT NULL CHECK (item_type IN ('book', 'podcast', 'episode')),
  parent_id       TEXT,
  title           TEXT,
  image           TEXT,
  category_id     TEXT,
  reviews_off     INTEGER NOT NULL DEFAULT 0,
  burst_paused_at INTEGER,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS items_burst ON items (burst_paused_at) WHERE burst_paused_at IS NOT NULL;

-- One user. reviewer_id is the only id the public ever sees.
CREATE TABLE IF NOT EXISTS reviewers (
  uid               TEXT    PRIMARY KEY,
  reviewer_id       TEXT    NOT NULL UNIQUE,
  name              TEXT,
  name_status       TEXT    NOT NULL DEFAULT 'none'
                    CHECK (name_status IN ('none', 'published', 'held', 'rejected')),
  pending_name      TEXT,
  name_changed_at   INTEGER,
  level             INTEGER NOT NULL DEFAULT 0 CHECK (level BETWEEN 0 AND 7),
  level_updated_at  INTEGER,
  show_level        INTEGER NOT NULL DEFAULT 1,
  terms_accepted_at INTEGER,
  banned            INTEGER NOT NULL DEFAULT 0,
  banned_at         INTEGER,
  rejected_flags    INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS reviewers_held_names ON reviewers (name_changed_at) WHERE name_status = 'held';
CREATE INDEX IF NOT EXISTS reviewers_banned ON reviewers (banned_at) WHERE banned = 1;

-- One helpful vote. The primary key's prefix serves "votes on one review".
CREATE TABLE IF NOT EXISTS votes (
  item_id    TEXT    NOT NULL,
  review_uid TEXT    NOT NULL,
  voter_uid  TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (item_id, review_uid, voter_uid)
) STRICT;

-- GET /v1/me lists a user's most recent votes.
CREATE INDEX IF NOT EXISTS votes_voter ON votes (voter_uid, created_at);

-- One flag. outcome is NULL until an admin decides: 'upheld' or 'rejected'. Flags on a comment's
-- old text are deleted when the writer changes the text.
CREATE TABLE IF NOT EXISTS flags (
  item_id     TEXT    NOT NULL,
  review_uid  TEXT    NOT NULL,
  flagger_uid TEXT    NOT NULL,
  reason      TEXT    NOT NULL,
  counted     INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  outcome     TEXT    CHECK (outcome IS NULL OR outcome IN ('upheld', 'rejected')),
  PRIMARY KEY (item_id, review_uid, flagger_uid)
) STRICT;

-- Account deletion removes a user's own flags.
CREATE INDEX IF NOT EXISTS flags_flagger ON flags (flagger_uid);

-- One user blocking one reviewer.
CREATE TABLE IF NOT EXISTS blocks (
  uid         TEXT    NOT NULL,
  reviewer_id TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (uid, reviewer_id)
) STRICT;

-- GET /v1/me lists a user's most recent blocks.
CREATE INDEX IF NOT EXISTS blocks_uid_created ON blocks (uid, created_at);

-- Account deletion removes other users' blocks of the deleted reviewer.
CREATE INDEX IF NOT EXISTS blocks_reviewer ON blocks (reviewer_id);

-- Server switches. Values are JSON text.
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

-- Both off until the owner turns reviews on in the portal.
INSERT OR IGNORE INTO settings (key, value) VALUES
  ('posting_enabled', 'false'),
  ('reading_enabled', 'false'),
  ('hold_mode', '"off"'),
  ('off_categories', '[]');

-- Word list and reserved names, stored cleaned.
CREATE TABLE IF NOT EXISTS words (
  word     TEXT    NOT NULL,
  kind     TEXT    NOT NULL CHECK (kind IN ('word', 'reserved_name')),
  added_by TEXT    NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (word, kind)
) STRICT;

-- One admin action.
CREATE TABLE IF NOT EXISTS admin_log (
  id         INTEGER PRIMARY KEY,
  admin_uid  TEXT    NOT NULL,
  action     TEXT    NOT NULL,
  target     TEXT,
  details    TEXT,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS admin_log_created ON admin_log (created_at);

-- Daily limits. day is floor(ms / 86400000), UTC. Day first so old days are deleted by key range.
CREATE TABLE IF NOT EXISTS daily_counts (
  day   INTEGER NOT NULL,
  uid   TEXT    NOT NULL,
  kind  TEXT    NOT NULL CHECK (kind IN ('comment', 'vote', 'flag')),
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, uid, kind)
) STRICT;

-- New ratings per item and day, for the burst pause.
CREATE TABLE IF NOT EXISTS item_day_counts (
  item_id TEXT    NOT NULL,
  day     INTEGER NOT NULL,
  ratings INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (item_id, day)
) STRICT;

CREATE INDEX IF NOT EXISTS item_day_counts_day ON item_day_counts (day);
