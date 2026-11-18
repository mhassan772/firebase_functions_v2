const assert = require("node:assert/strict");
const test = require("node:test");
const { Timestamp } = require("firebase-admin/firestore");
const {
  BULK_MARK_GROUP_SIZE,
  MAX_EPISODES_PER_RECORD,
  auditDocId,
  canonicalPodcastId,
  episodeIndexIdOf,
  isEpisodeListener,
  rankEpisodesByDistinctUsers,
  resolvePopularEpisodesSettings,
  podcastIndexIdOf,
  changedSince,
  collectChangedEvents,
  collectionStart,
  convertEventsForChange,
  convertEventsFromDoc,
  deniedPodcastIdsFrom,
  denyDocCountFrom,
  followEventsForChange,
  followEventsFromDoc,
  isListened,
  listenEventsFromDoc,
  missingDocNumbers,
  parseDate,
  rankPodcastsByDistinctUsers,
  replacementDocCountFrom,
  replacementMetadataFrom,
  replacementsFrom,
  resolvePopularPodcastsSettings,
  withinRetention,
} = require("../lib/handlers/podcastAuditHandlers");

const NOW = new Date("2026-10-08T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const ago = (ms) => new Date(NOW.getTime() - ms);
const iso = (ms) => ago(ms).toISOString();
const SETTINGS = resolvePopularPodcastsSettings(undefined);

// The app stores podcast ids as `p-` plus the Podcast Index feed id.
const subscription = (podcastId, overrides = {}) => ({
  podcastId: `p-${podcastId}`,
  subscribedAt: iso(HOUR),
  updatedAt: iso(HOUR),
  deleted: false,
  position: 0,
  autoAddEnabled: false,
  ...overrides,
});

const conversion = (podcastId, overrides = {}) => ({
  podcastId: `p-${podcastId}`,
  bookGuid: `book-${podcastId}`,
  convertedAt: iso(HOUR),
  chapters: [],
  episodeMappings: {},
  lastChapterIndex: 0,
  deleted: false,
  ...overrides,
});

const episode = (episodeId, overrides = {}) => ({
  episodeId,
  podcastId: "p-100",
  positionInSeconds: 300,
  duration: 3600,
  updatedAt: Timestamp.fromDate(ago(HOUR)),
  deleted: false,
  ...overrides,
});

const ids = (result) => result.events.map((event) => event.id);
const dates = (result) => Object.fromEntries(result.events.map((event) => [event.id, event.data.timestamp.toISOString()]));

const RETENTION = 65;

test("a trigger records added follows inside retention, dated by subscribedAt", () => {
  const before = { subscriptions: [subscription("1"), subscription("2", { deleted: true })] };
  const after = {
    subscriptions: [
      subscription("1"), // already followed
      subscription("2"), // re-followed after a delete
      subscription("3"), // new
      subscription("4", { subscribedAt: iso(5 * DAY) }), // pushed days later by an offline old app
      subscription("5", { deleted: true }), // new but deleted
      subscription("6", { subscribedAt: iso(70 * DAY) }), // past retention
    ],
  };
  const result = followEventsForChange("u1", before, after, NOW, RETENTION);
  assert.deepEqual(dates(result), {
    "follow_u1_p-2": iso(HOUR),
    "follow_u1_p-3": iso(HOUR),
    "follow_u1_p-4": iso(5 * DAY),
  });
  assert.equal(result.skipped, 0);
  assert.deepEqual(result.events[1].data, {
    podcast_id: "p-3",
    user_guid: "u1",
    action: "follow",
    timestamp: ago(HOUR),
  });
});

test("a trigger adds nothing for an existing follow, an unfollow or a deleted document", () => {
  const before = { subscriptions: [subscription("1", { subscribedAt: iso(5 * DAY) })] };
  assert.deepEqual(ids(followEventsForChange("u1", before, before, NOW, RETENTION)), []);
  assert.deepEqual(
    ids(followEventsForChange("u1", before, { subscriptions: [subscription("1", { deleted: true })] }, NOW, RETENTION)),
    [],
  );
  assert.deepEqual(ids(followEventsForChange("u1", before, undefined, NOW, RETENTION)), []);
});

test("a first sync keeps only the restored follows inside retention, with their real dates", () => {
  const restored = {
    subscriptions: [subscription("1", { subscribedAt: iso(30 * DAY) }), subscription("2", { subscribedAt: iso(400 * DAY) })],
  };
  assert.deepEqual(dates(followEventsForChange("u1", undefined, restored, NOW, RETENTION)), {
    "follow_u1_p-1": iso(30 * DAY),
  });
});

test("a trigger counts only newly unreadable dates, and pulls a future date back to now", () => {
  const bad = subscription("1", { subscribedAt: "not a date" });
  assert.equal(followEventsForChange("u1", {}, { subscriptions: [bad] }, NOW, RETENTION).skipped, 1);
  assert.equal(followEventsForChange("u1", { subscriptions: [bad] }, { subscriptions: [bad] }, NOW, RETENTION).skipped, 0);
  const future = followEventsForChange(
    "u1",
    {},
    { subscriptions: [subscription("2", { subscribedAt: iso(-HOUR) })] },
    NOW,
    RETENTION,
  );
  assert.deepEqual(dates(future), { "follow_u1_p-2": NOW.toISOString() });
});

test("malformed documents produce nothing rather than throwing", () => {
  for (const after of [null, {}, { subscriptions: "x" }, { subscriptions: [null, 1, { deleted: false }] }]) {
    assert.deepEqual(ids(followEventsForChange("u1", undefined, after, NOW, RETENTION)), []);
  }
});

test("a trigger records conversions by the same rules, with their book", () => {
  const before = { convertedPodcasts: [conversion("1")] };
  const after = {
    convertedPodcasts: [
      conversion("1"),
      conversion("3"),
      conversion("4", { convertedAt: iso(5 * DAY) }),
      conversion("5", { convertedAt: iso(70 * DAY) }),
      conversion("6", { convertedAt: "bad" }),
    ],
  };
  const result = convertEventsForChange("u1", before, after, NOW, RETENTION);
  assert.deepEqual(result.events, [
    {
      collection: "converted_podcast_audit",
      id: "convert_u1_p-3",
      data: { podcast_id: "p-3", book_guid: "book-3", user_guid: "u1", action: "convert", timestamp: ago(HOUR) },
    },
    {
      collection: "converted_podcast_audit",
      id: "convert_u1_p-4",
      data: { podcast_id: "p-4", book_guid: "book-4", user_guid: "u1", action: "convert", timestamp: ago(5 * DAY) },
    },
  ]);
  assert.equal(result.skipped, 1);
});

test("follows and conversions from a stored document are dated by their own dates", () => {
  const follows = followEventsFromDoc("u1", {
    subscriptions: [
      subscription("1", { subscribedAt: iso(10 * DAY) }),
      subscription("2", { deleted: true }),
      subscription("3", { subscribedAt: "?" }),
    ],
  });
  assert.deepEqual(dates(follows), { "follow_u1_p-1": iso(10 * DAY) });
  assert.equal(follows.skipped, 1);

  const converts = convertEventsFromDoc("u1", { convertedPodcasts: [conversion("7", { convertedAt: iso(4 * DAY) })] });
  assert.deepEqual(dates(converts), { "convert_u1_p-7": iso(4 * DAY) });
});

test("any playback counts as a listen, unless the episode is deleted", () => {
  assert.equal(isListened(30, false), true);
  assert.equal(isListened(1, false), true);
  assert.equal(isListened(0, false), false);
  assert.equal(isListened(30, true), false);
});

test("one listen event per podcast, dated by its latest listened episode", () => {
  const result = listenEventsFromDoc(
    "u1",
    {
      episodes: [
        // Podcast 100: an old listen is re-dated by a newer one.
        episode("e1", { updatedAt: Timestamp.fromDate(ago(70 * DAY)) }),
        episode("e2", { updatedAt: Timestamp.fromDate(ago(2 * HOUR)) }),
        // Unplayed or deleted episodes never move the date.
        episode("e3", { positionInSeconds: 0, updatedAt: Timestamp.fromDate(ago(HOUR)) }),
        episode("e4", { deleted: true, updatedAt: Timestamp.fromDate(ago(HOUR)) }),
        // Podcast 200: 30 seconds played is enough, with an epoch-millisecond date.
        episode("e5", { podcastId: "p-200", positionInSeconds: 30, updatedAt: ago(3 * DAY).getTime() }),
        // Podcast 300: only an unreadable date.
        episode("e6", { podcastId: "p-300", updatedAt: "garbage" }),
        // No podcast id: cannot be ranked.
        episode("e7", { podcastId: null }),
      ],
      updateTimestamp: Timestamp.fromDate(NOW),
    },
  );
  assert.deepEqual(dates(result), {
    "listen_u1_p-100": iso(2 * HOUR),
    "listen_u1_p-200": iso(3 * DAY),
  });
  assert.equal(result.skipped, 1);
  assert.deepEqual(result.events[0].data, {
    podcast_id: "p-100",
    user_guid: "u1",
    action: "listen",
    timestamp: ago(2 * HOUR),
  });
});

test("re-listening to the same episode moves its podcast's date forward", () => {
  const first = listenEventsFromDoc("u1", { episodes: [episode("e1", { updatedAt: Timestamp.fromDate(ago(40 * DAY)) })] });
  const again = listenEventsFromDoc("u1", { episodes: [episode("e1", { updatedAt: Timestamp.fromDate(ago(HOUR)) })] });
  assert.deepEqual(ids(first), ids(again));
  assert.deepEqual(dates(again), { "listen_u1_p-100": iso(HOUR) });
});

test("retention drops old events and pulls future ones back to now", () => {
  const events = [
    { collection: "podcast_audit", id: "a", data: { timestamp: ago(66 * DAY) } },
    { collection: "podcast_audit", id: "b", data: { timestamp: ago(64 * DAY) } },
    { collection: "podcast_audit", id: "c", data: { timestamp: ago(-DAY) } },
  ];
  const kept = withinRetention(events, NOW, 65);
  assert.deepEqual(kept.map((e) => e.id), ["b", "c"]);
  assert.equal(kept[1].data.timestamp.getTime(), NOW.getTime());
  assert.equal(events[2].data.timestamp.getTime(), ago(-DAY).getTime(), "the input is not changed");
});

test("the daily collection reads only documents changed after since", () => {
  const since = ago(DAY);
  const docs = [
    {
      source: "episode_progress",
      uid: "u1",
      data: { episodes: [episode("e1")], updateTimestamp: Timestamp.fromDate(ago(HOUR)) },
    },
    {
      source: "episode_progress",
      uid: "u2",
      data: { episodes: [episode("e1")], updateTimestamp: Timestamp.fromDate(ago(2 * DAY)) },
    },
    {
      source: "podcast_subscriptions",
      uid: "u1",
      data: {
        subscriptions: [subscription("1", { subscribedAt: iso(40 * DAY) }), subscription("2", { subscribedAt: iso(90 * DAY) })],
        updatedAt: Timestamp.fromDate(ago(HOUR)),
      },
    },
    // Written by an old app version: no top-level updatedAt, so left to the trigger.
    { source: "podcast_subscriptions", uid: "u3", data: { subscriptions: [subscription("1")] } },
    {
      source: "converted_podcasts",
      uid: "u1",
      data: { convertedPodcasts: [conversion("9", { convertedAt: "bad" }), conversion("8")], updatedAt: Timestamp.fromDate(ago(HOUR)) },
    },
  ];
  const result = collectChangedEvents(docs, since, NOW, SETTINGS);
  assert.equal(result.documents, 3);
  assert.equal(result.skipped, 1);
  // The 90-day-old follow is past the 65-day retention.
  assert.deepEqual(dates(result), {
    "listen_u1_p-100": iso(HOUR),
    "follow_u1_p-1": iso(40 * DAY),
    "convert_u1_p-8": iso(HOUR),
  });
  assert.equal(changedSince({ source: "episode_progress", uid: "u", data: { updateTimestamp: 5 } }, NOW), false);
});

test("collection starts a day before the last run, or two days back the first time", () => {
  assert.equal(collectionStart(Timestamp.fromDate(ago(DAY)), NOW).getTime(), ago(2 * DAY).getTime());
  assert.equal(collectionStart(undefined, NOW).getTime(), ago(2 * DAY).getTime());
  assert.equal(collectionStart(Timestamp.fromDate(ago(10 * DAY)), NOW).getTime(), ago(11 * DAY).getTime());
});

test("dates are read from every stored form", () => {
  const date = new Date("2026-10-01T08:00:00.000Z");
  assert.equal(parseDate(Timestamp.fromDate(date)).getTime(), date.getTime());
  assert.equal(parseDate({ _seconds: date.getTime() / 1000, _nanoseconds: 0 }).getTime(), date.getTime());
  assert.equal(parseDate(date.getTime()).getTime(), date.getTime());
  assert.equal(parseDate(date.getTime() / 1000).getTime(), date.getTime());
  assert.equal(parseDate(String(date.getTime())).getTime(), date.getTime());
  assert.equal(parseDate(date.toISOString()).getTime(), date.getTime());
  for (const bad of [undefined, null, "", "x", NaN, {}, true]) {
    assert.equal(parseDate(bad), null);
  }
});

test("audit ids never contain a slash", () => {
  assert.equal(auditDocId("listen", "u1", "a/b/c"), "listen_u1_a_b_c");
});

test("the ranking counts distinct users, and old bare feed ids count with p- ids", () => {
  const records = [
    // One user who follows and listens counts once.
    { podcast_id: "p-1", user_guid: "a", action: "follow" },
    { podcast_id: "p-1", user_guid: "a", action: "listen" },
    { podcast_id: "p-2", user_guid: "a", action: "listen" },
    { podcast_id: "2", user_guid: "b", action: "follow" },
    { podcast_id: "p-3", user_guid: "c", action: "convert" },
  ];
  assert.deepEqual(rankPodcastsByDistinctUsers(records, new Set(), 10, new Set(["follow", "listen"])), [
    { podcast_id: "p-2", users: 2 },
    { podcast_id: "p-1", users: 1 },
  ]);
});

test("the converted ranking counts a user who converted and listened once, and ignores other actions", () => {
  const records = [
    { podcast_id: "p-1", user_guid: "a", action: "convert" },
    { podcast_id: "p-1", user_guid: "a", action: "listen" },
    { podcast_id: "p-1", user_guid: "b", action: "listen" },
    { podcast_id: "p-2", user_guid: "c", action: "convert" },
    { podcast_id: "p-3", user_guid: "d", action: "unknown" },
    { podcast_id: "p-3", user_guid: "e" },
  ];
  assert.deepEqual(rankPodcastsByDistinctUsers(records, new Set(), 10, new Set(["convert", "listen"])), [
    { podcast_id: "p-1", users: 2 },
    { podcast_id: "p-2", users: 1 },
  ]);
});

test("the ranking drops denied podcasts and malformed records, and keeps ties in feed id order", () => {
  const records = [
    { podcast_id: "p-30", user_guid: "a" },
    { podcast_id: "p-4", user_guid: "a" },
    { podcast_id: 100, user_guid: "a" },
    { podcast_id: "other-source", user_guid: "a" },
    { podcast_id: "p-920666", user_guid: "a" },
    { podcast_id: "p-920666", user_guid: "b" },
    { podcast_id: "", user_guid: "c" },
    { user_guid: "c" },
    { podcast_id: "p-5" },
  ];
  // The deny list holds bare feed ids.
  const denied = new Set(["920666"]);
  assert.deepEqual(rankPodcastsByDistinctUsers(records, denied, 10), [
    { podcast_id: "p-4", users: 1 },
    { podcast_id: "p-30", users: 1 },
    { podcast_id: "p-100", users: 1 },
    { podcast_id: "other-source", users: 1 },
  ]);
  assert.deepEqual(rankPodcastsByDistinctUsers(records.slice().reverse(), denied, 2), [
    { podcast_id: "p-4", users: 1 },
    { podcast_id: "p-30", users: 1 },
  ]);
});

const link = (from, to, overrides = {}) => ({
  fromPodcastIndexId: from,
  fromTitle: `from ${from}`,
  fromImage: "",
  toPodcastIndexId: to,
  toTitle: `to ${to}`,
  toImage: `https://img/${to}.jpg`,
  replacedAt: Timestamp.fromDate(NOW),
  ...overrides,
});

test("a replaced podcast's users count toward its replacement, even though it is denied", () => {
  const records = [
    { podcast_id: "p-1", user_guid: "a", action: "follow" },
    { podcast_id: "1", user_guid: "b", action: "listen" },
    { podcast_id: "p-9", user_guid: "c", action: "follow" },
    { podcast_id: "p-2", user_guid: "d", action: "follow" },
    { podcast_id: "p-2", user_guid: "e", action: "follow" },
  ];
  // The portal denies every replaced podcast.
  const denied = new Set(["1"]);
  const replacements = new Map([["p-1", "p-9"]]);
  assert.deepEqual(rankPodcastsByDistinctUsers(records, denied, 10, new Set(["follow", "listen"]), replacements), [
    { podcast_id: "p-9", users: 3 },
    { podcast_id: "p-2", users: 2 },
  ]);
});

test("a user of both a replaced podcast and its replacement counts once, and a denied replacement stays out", () => {
  const records = [
    { podcast_id: "p-1", user_guid: "a", action: "convert" },
    { podcast_id: "p-9", user_guid: "a", action: "listen" },
    { podcast_id: "p-3", user_guid: "b", action: "convert" },
    { podcast_id: "p-4", user_guid: "c", action: "convert" },
  ];
  // Several replaced podcasts can share one replacement.
  const replacements = new Map([["p-1", "p-9"], ["p-3", "p-9"], ["p-4", "p-8"]]);
  assert.deepEqual(rankPodcastsByDistinctUsers(records, new Set(["1", "3", "4"]), 10, undefined, replacements), [
    { podcast_id: "p-9", users: 2 },
    { podcast_id: "p-8", users: 1 },
  ]);
  assert.deepEqual(rankPodcastsByDistinctUsers(records, new Set(["1", "3", "4", "9"]), 10, undefined, replacements), [
    { podcast_id: "p-8", users: 1 },
  ]);
});

test("without replacements the ranking is unchanged", () => {
  const records = [
    { podcast_id: "p-1", user_guid: "a" },
    { podcast_id: "p-9", user_guid: "b" },
    { podcast_id: "p-9", user_guid: "c" },
    { podcast_id: "other-source", user_guid: "d" },
  ];
  const denied = new Set(["1"]);
  const expected = [
    { podcast_id: "p-9", users: 2 },
    { podcast_id: "other-source", users: 1 },
  ];
  assert.deepEqual(rankPodcastsByDistinctUsers(records, denied, 10), expected);
  assert.deepEqual(rankPodcastsByDistinctUsers(records, denied, 10, undefined, undefined), expected);
  assert.deepEqual(rankPodcastsByDistinctUsers(records, denied, 10, undefined, new Map()), expected);
});

test("replacement links are read by feed id, skipping unusable ones", () => {
  const docs = [
    {
      replaced_podcasts: [
        link(1, 9),
        link("p-2", "9"), // p- and bare string ids are read as the app's ids are
        link(3, 3), // a podcast replaced by itself
        link(0, 9),
        link(-4, 9),
        link(5, 0),
        link(6, null),
        link(undefined, 9),
        link("abc", 9),
        link(7, 1.5),
        null,
        "x",
      ],
    },
    { replaced_podcasts: [link(1, 8), link(10, 11)] }, // a repeated replaced podcast keeps its first link
    { replaced_podcasts: [] }, // a leftover chunk
    { replaced_podcasts: "x" },
    {},
    undefined,
  ];
  assert.deepEqual([...replacementsFrom(docs)], [
    ["p-1", "p-9"],
    ["p-2", "p-9"],
    ["p-10", "p-11"],
  ]);
  assert.equal(replacementsFrom([]).size, 0);
  assert.deepEqual(replacementMetadataFrom([{ replaced_podcasts: [link(1, 9), link(3, 3), link(10, 11, { toTitle: "" })] }]), [
    { podcastIndexId: 9, title: "to 9", image: "https://img/9.jpg" },
    { podcastIndexId: 11, title: "", image: "https://img/11.jpg" },
  ]);
});

test("the replacement document count is read from settings_metadata", () => {
  assert.equal(replacementDocCountFrom({ replaced_podcasts: { number_of_documents: 2, last_update_at: NOW } }), 2);
  assert.equal(replacementDocCountFrom({ replaced_podcasts: { number_of_documents: "3" } }), 3);
  for (const bad of [undefined, null, {}, { replaced_podcasts: null }, { replaced_podcasts: { number_of_documents: "x" } }]) {
    assert.equal(replacementDocCountFrom(bad), 0, JSON.stringify(bad));
  }
  assert.equal(replacementDocCountFrom({ replaced_podcasts: { number_of_documents: -2 } }), 0);
});

test("a missing replacement document is reported by its number", () => {
  assert.deepEqual(missingDocNumbers([{ exists: true }, { exists: false }, { exists: true }, { exists: false }]), [2, 4]);
  assert.deepEqual(missingDocNumbers([{ exists: true }]), []);
  assert.deepEqual(missingDocNumbers([]), []);
});

test("feed ids are read from p- ids and bare numbers only", () => {
  assert.equal(podcastIndexIdOf("p-920666"), 920666);
  assert.equal(podcastIndexIdOf("920666"), 920666);
  assert.equal(podcastIndexIdOf(920666), 920666);
  for (const bad of ["p-", "p-12a", "e-12", "p--1", "0", "abc", null, undefined]) {
    assert.equal(podcastIndexIdOf(bad), null, String(bad));
  }
  assert.equal(canonicalPodcastId("920666"), "p-920666");
  assert.equal(canonicalPodcastId("other-source"), "other-source");
});

test("the deny list is read like the app reads it", () => {
  assert.equal(denyDocCountFrom({ podcasts_filtering: { number_of_admin_deny: 2 } }), 2);
  assert.equal(denyDocCountFrom({ podcasts_filtering: { number_of_admin_deny: "3" } }), 3);
  assert.equal(denyDocCountFrom({}), 0);
  assert.equal(denyDocCountFrom(undefined), 0);
  const denied = deniedPodcastIdsFrom([
    { denied_podcasts: [{ podcastIndexId: 920666, title: "x" }, { podcastIndexId: "12" }, { podcastIndexId: "p-7" }, { title: "no id" }] },
    undefined,
    { denied_podcasts: "x" },
  ]);
  assert.deepEqual([...denied].sort(), ["12", "7", "920666"]);
});

test("settings fall back to defaults and retention stays past the window", () => {
  assert.deepEqual(SETTINGS, { windowDays: 60, retentionDays: 65, listLength: 50 });
  assert.deepEqual(
    resolvePopularPodcastsSettings({
      popularPodcastsDays: 40,
      popularPodcastsAuditRetentionDays: 40,
      numberOfPopularPodcastsToReturn: 12,
    }),
    { windowDays: 40, retentionDays: 41, listLength: 12 },
  );
});

test("an episode listener is five minutes in, or at the end of a shorter episode", () => {
  assert.equal(isEpisodeListener(300, 3600, false), true);
  assert.equal(isEpisodeListener(299, 3600, false), false);
  assert.equal(isEpisodeListener(118, 120, false), true, "finished, within the app's two seconds");
  assert.equal(isEpisodeListener(117, 120, false), false);
  assert.equal(isEpisodeListener(200, 0, false), false, "an unknown duration cannot be finished");
  assert.equal(isEpisodeListener(0, 0, false), false);
  assert.equal(isEpisodeListener(900, 3600, true), false, "deleted");
});

test("only the app's own episode ids are counted", () => {
  assert.equal(episodeIndexIdOf("e-63063500232"), 63063500232);
  for (const bad of ["63063500232", "e-", "e-12x", "p-12", "e-0", "", null, undefined, 12]) {
    assert.equal(episodeIndexIdOf(bad), null, String(bad));
  }
});

test("a listen record lists the episodes the user is a listener of, with their latest date", () => {
  const result = listenEventsFromDoc("u1", {
    episodes: [
      episode("e-11", { positionInSeconds: 900, updatedAt: Timestamp.fromDate(ago(3 * DAY)) }),
      // The same episode twice keeps the later date.
      episode("e-11", { positionInSeconds: 900, updatedAt: Timestamp.fromDate(ago(DAY)) }),
      // Played, so it dates the podcast, but not for long enough to count as a listener.
      episode("e-12", { positionInSeconds: 40, updatedAt: Timestamp.fromDate(ago(HOUR)) }),
      // Finished short episode.
      episode("e-13", { positionInSeconds: 90, duration: 91, updatedAt: Timestamp.fromDate(ago(2 * DAY)) }),
      // Not an episode id the app can open from the chart.
      episode("legacy-14", { positionInSeconds: 900 }),
      episode("e-15", { positionInSeconds: 900, deleted: true }),
      // Another podcast with nothing that counts: its record carries no list at all.
      episode("e-21", { podcastId: "p-200", positionInSeconds: 10 }),
    ],
  });
  const byId = Object.fromEntries(result.events.map((event) => [event.id, event.data]));
  assert.deepEqual(byId["listen_u1_p-100"].episodes, { "e-11": ago(DAY).getTime(), "e-13": ago(2 * DAY).getTime() });
  assert.equal(byId["listen_u1_p-100"].timestamp.getTime(), ago(HOUR).getTime());
  assert.equal("episodes" in byId["listen_u1_p-200"], false);
  // The dry-run file is JSON: the list must survive it unchanged.
  assert.deepEqual(JSON.parse(JSON.stringify(byId["listen_u1_p-100"].episodes)), byId["listen_u1_p-100"].episodes);
});

test("a listen record keeps only its latest episodes", () => {
  const many = Array.from({ length: MAX_EPISODES_PER_RECORD + 5 }, (_, i) =>
    episode(`e-${i + 1}`, { positionInSeconds: 900, updatedAt: Timestamp.fromDate(ago((i + 1) * HOUR)) }),
  );
  const [event] = listenEventsFromDoc("u1", { episodes: many }).events;
  const kept = Object.keys(event.data.episodes);
  assert.equal(kept.length, MAX_EPISODES_PER_RECORD);
  assert.equal(kept.includes("e-1"), true);
  assert.equal(kept.includes(`e-${MAX_EPISODES_PER_RECORD + 1}`), false, "the oldest are left out");
});

test("retention holds the listed episodes to the same limits as the record", () => {
  const listen = (id, timestamp, episodes) => ({
    collection: "podcast_audit",
    id,
    data: { podcast_id: "p-1", user_guid: "u1", action: "listen", timestamp, episodes },
  });
  const events = [
    listen("a", ago(HOUR), { "e-1": ago(70 * DAY).getTime(), "e-2": ago(2 * DAY).getTime(), "e-3": ago(-DAY).getTime() }),
    listen("b", ago(HOUR), { "e-4": ago(80 * DAY).getTime() }),
    listen("c", ago(HOUR), "garbage"),
  ];
  const kept = withinRetention(events, NOW, 65);
  assert.deepEqual(kept[0].data.episodes, { "e-2": ago(2 * DAY).getTime(), "e-3": NOW.getTime() });
  assert.equal("episodes" in kept[1].data, false, "no episode left: the field is dropped");
  assert.equal("episodes" in kept[2].data, false);
  assert.deepEqual(Object.keys(events[0].data.episodes), ["e-1", "e-2", "e-3"], "the input is not changed");
});

test("episodes are ranked by distinct listeners inside the window", () => {
  const listen = (uid, podcastId, episodes, action = "listen") => ({ user_guid: uid, podcast_id: podcastId, action, episodes });
  const recent = ago(2 * DAY).getTime();
  const records = [
    listen("u1", "p-1", { "e-10": recent, "e-11": recent }),
    listen("u2", "p-1", { "e-10": Timestamp.fromDate(ago(DAY)), "e-11": ago(40 * DAY).getTime() }),
    listen("u3", "p-1", { "e-10": recent }),
    // The same user under a second, older podcast id for the same episode counts once.
    listen("u3", "p-9", { "e-10": recent }),
    // Two episodes tied on listeners: the newer id leads.
    listen("u1", "p-2", { "e-20": recent, "e-25": recent }),
    listen("u2", "p-2", { "e-20": recent, "e-25": recent }),
    // Denied podcast, a follow record, a record with no list and unreadable entries are ignored.
    listen("u1", "p-3", { "e-30": recent }),
    listen("u2", "p-3", { "e-30": recent }),
    listen("u4", "p-1", { "e-10": recent }, "follow"),
    listen("u5", "p-1", undefined),
    listen("u6", "p-1", { "e-10": "garbage", "legacy": recent }),
    listen("u7", "p-1", ["e-10"]),
  ];
  const ranked = rankEpisodesByDistinctUsers(records, new Set(["3"]), ago(30 * DAY), 2);
  assert.deepEqual(ranked, [
    { episode_id: "e-10", podcast_id: "p-1", users: 3 },
    { episode_id: "e-25", podcast_id: "p-2", users: 2 },
    { episode_id: "e-20", podcast_id: "p-2", users: 2 },
  ]);
  assert.deepEqual(
    rankEpisodesByDistinctUsers(records, new Set(), ago(30 * DAY), 1).find((entry) => entry.episode_id === "e-11"),
    { episode_id: "e-11", podcast_id: "p-1", users: 1 },
    "a listen older than the window is not counted",
  );
});

test("episode chart settings fall back to defaults and stay inside the podcast window", () => {
  assert.deepEqual(resolvePopularEpisodesSettings(undefined, SETTINGS), {
    windowDays: 30,
    minListeners: 10,
    perPodcast: 2,
    listLength: 100,
  });
  assert.deepEqual(
    resolvePopularEpisodesSettings(
      { popularEpisodesDays: 90, popularEpisodesMinListeners: 3, popularEpisodesPerPodcast: 1, numberOfPopularEpisodesToReturn: 40 },
      SETTINGS,
    ),
    { windowDays: 60, minListeners: 3, perPodcast: 1, listLength: 40 },
  );
});

test("episodes marked as heard together date the podcast but are not listed as listened", () => {
  const markedAt = Timestamp.fromDate(ago(HOUR));
  const marked = Array.from({ length: BULK_MARK_GROUP_SIZE }, (_, i) =>
    episode(`e-${i + 1}`, { positionInSeconds: 3600, updatedAt: markedAt }),
  );
  const result = listenEventsFromDoc("u1", {
    episodes: [...marked, episode("e-50", { positionInSeconds: 900, updatedAt: Timestamp.fromDate(ago(2 * DAY)) })],
  });
  const [event] = result.events;
  assert.equal(event.data.timestamp.getTime(), ago(HOUR).getTime(), "the podcast is still dated by the mark");
  assert.deepEqual(event.data.episodes, { "e-50": ago(2 * DAY).getTime() });

  // One fewer in the same second is ordinary syncing, and counts.
  const few = listenEventsFromDoc("u1", { episodes: marked.slice(1) }).events[0];
  assert.equal(Object.keys(few.data.episodes).length, BULK_MARK_GROUP_SIZE - 1);
});
