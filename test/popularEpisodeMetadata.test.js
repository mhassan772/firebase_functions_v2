const assert = require("node:assert/strict");
const test = require("node:test");
const {
  MAX_DESCRIPTION_CHARS,
  enrichEpisodeRanking,
  episodeMetadataFrom,
  fitChartSize,
  podcastIndexEpisodeLookup,
  storedEpisodesById,
} = require("../lib/handlers/popularEpisodeMetadata");

const KEYS = { apiKey: "FAKEKEY", apiSecret: "fake$secret" };
const NOW = new Date("2026-11-18T00:15:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const piEpisode = (id, feedId, overrides = {}) => ({
  id,
  feedId,
  title: `Episode ${id}`,
  enclosureUrl: `https://audio/${id}.mp3`,
  feedTitle: `Feed ${feedId}`,
  feedImage: `https://img/feed-${feedId}.jpg`,
  ...overrides,
});
const ranked = (id, feedId, users) => ({ episode_id: `e-${id}`, podcast_id: `p-${feedId}`, users });
const stored = (id, feedId, daysOld, overrides = {}) => [
  id,
  { episode: episodeMetadataFrom(piEpisode(id, feedId, overrides)), checkedAt: NOW.getTime() - daysOld * DAY },
];
const base = { previous: new Map(), podcasts: new Map(), isDenied: () => false, limit: 10, perPodcast: 2, maxLookups: 10, now: NOW };

test("an episode keeps the fields the app reads and needs an id, a feed, a title and an audio link", () => {
  assert.deepEqual(
    episodeMetadataFrom({
      id: "63063500232",
      feedId: 7047251,
      title: " عنوان ",
      enclosureUrl: "https://audio/1.mp3",
      enclosureType: "audio/mpeg",
      enclosureLength: 1234,
      duration: 1800,
      datePublished: 1763000000,
      image: "",
      feedTitle: "بودكاست",
      feedImage: "https://img/f.jpg",
      link: "https://site/1",
      chaptersUrl: null,
      description: " <p>00:00 مقدمة</p> ",
      guid: "abc",
    }),
    {
      id: 63063500232,
      feedId: 7047251,
      title: "عنوان",
      enclosureUrl: "https://audio/1.mp3",
      enclosureType: "audio/mpeg",
      enclosureLength: 1234,
      duration: 1800,
      datePublished: 1763000000,
      feedTitle: "بودكاست",
      feedImage: "https://img/f.jpg",
      link: "https://site/1",
      description: "<p>00:00 مقدمة</p>",
    },
  );
  assert.equal(
    "description" in episodeMetadataFrom(piEpisode(1, 2, { description: "x".repeat(MAX_DESCRIPTION_CHARS + 1) })),
    false,
    "a description too long to carry is left out, not cut",
  );
  for (const missing of ["id", "feedId", "title", "enclosureUrl"]) {
    assert.equal(episodeMetadataFrom(piEpisode(1, 2, { [missing]: "" })), null, missing);
  }
  // Podcast Index sends an empty list for an id it does not know.
  assert.equal(episodeMetadataFrom([]), null);
  assert.equal(episodeMetadataFrom(undefined), null);
});

test("a previous chart is indexed by episode id, skipping unreadable entries", () => {
  const byId = storedEpisodesById([
    { episode_id: "e-1", episode: piEpisode(1, 5), checked_at: 1000 },
    { episode_id: "e-2", episode: { id: 2 } },
    { episode_id: "e-3", episode: piEpisode(3, 5) },
    null,
  ]);
  assert.deepEqual([...byId.keys()], [1, 3]);
  assert.equal(byId.get(1).checkedAt, 1000);
  assert.equal(byId.get(3).checkedAt, 0, "an entry with no date counts as stale");
});

test("a fresh stored episode is reused and a stale or new one is looked up", async () => {
  const calls = [];
  const lookup = async (id) => {
    calls.push(id);
    return episodeMetadataFrom(piEpisode(id, { 2: 6, 3: 7 }[id], { title: `Looked up ${id}` }));
  };
  const result = await enrichEpisodeRanking([ranked(1, 5, 30), ranked(2, 6, 20), ranked(3, 7, 10)], {
    ...base,
    previous: new Map([stored(1, 5, 2), stored(2, 6, 9)]),
    lookup,
  });
  assert.deepEqual(calls, [2, 3]);
  assert.deepEqual(result.entries.map((e) => [e.episode_id, e.users, e.episode.title, e.checked_at]), [
    ["e-1", 30, "Episode 1", NOW.getTime() - 2 * DAY],
    ["e-2", 20, "Looked up 2", NOW.getTime()],
    ["e-3", 10, "Looked up 3", NOW.getTime()],
  ]);
  assert.equal(result.lookups, 2);
});

test("a failed lookup keeps a stale copy, and an episode with no data hands its place down", async () => {
  const result = await enrichEpisodeRanking([ranked(1, 5, 30), ranked(2, 6, 20), ranked(3, 7, 10)], {
    ...base,
    previous: new Map([stored(1, 5, 20), stored(3, 7, 1)]),
    lookup: async () => {
      throw new Error("down");
    },
    limit: 2,
  });
  assert.deepEqual(result.entries.map((e) => e.episode_id), ["e-1", "e-3"]);
  assert.equal(result.entries[0].checked_at, NOW.getTime() - 20 * DAY, "the stale date is kept, so it is tried again tomorrow");
  assert.deepEqual(result.dropped, ["e-2"]);
});

test("the lookup budget is respected and an answer for another episode is refused", async () => {
  let calls = 0;
  const result = await enrichEpisodeRanking([ranked(1, 5, 30), ranked(2, 5, 20), ranked(3, 6, 10)], {
    ...base,
    maxLookups: 2,
    lookup: async (id) => {
      calls++;
      return episodeMetadataFrom(piEpisode(id === 1 ? 999 : id, 5));
    },
  });
  assert.equal(calls, 2);
  assert.deepEqual(result.entries.map((e) => e.episode_id), ["e-2"]);
  assert.deepEqual(result.dropped, ["e-1", "e-3"]);
});

test("no podcast gets more than its share, and the feed Podcast Index names is the one checked", async () => {
  const previous = new Map([
    stored(1, 5, 0),
    stored(2, 5, 0),
    stored(3, 5, 0),
    // Synced under podcast 6, but Podcast Index says feed 8, which is denied.
    stored(4, 8, 0),
    // Synced under podcast 6, really feed 5, which is already full.
    stored(5, 5, 0),
    stored(6, 9, 0),
  ]);
  const result = await enrichEpisodeRanking(
    [ranked(1, 5, 60), ranked(2, 5, 50), ranked(3, 5, 40), ranked(4, 6, 30), ranked(5, 6, 20), ranked(6, 6, 10)],
    { ...base, previous, isDenied: (podcastId) => podcastId === "p-8" },
  );
  assert.deepEqual(result.entries.map((e) => [e.episode_id, e.podcast_id]), [
    ["e-1", "p-5"],
    ["e-2", "p-5"],
    ["e-6", "p-9"],
  ]);
  assert.deepEqual(result.dropped, []);
});

test("a missing podcast title or artwork comes from the podcast, and the artwork stands in for a missing image", async () => {
  const result = await enrichEpisodeRanking([ranked(1, 5, 30), ranked(2, 6, 20)], {
    ...base,
    previous: new Map([
      stored(1, 5, 0, { feedTitle: "", feedImage: "", image: "" }),
      stored(2, 6, 0, { image: "https://img/own.jpg" }),
    ]),
    podcasts: new Map([[5, { title: "From the chart", image: "https://img/chart.jpg" }]]),
  });
  assert.deepEqual(
    result.entries.map((e) => [e.episode.feedTitle, e.episode.feedImage, e.episode.image]),
    [
      ["From the chart", "https://img/chart.jpg", "https://img/chart.jpg"],
      ["Feed 6", "https://img/feed-6.jpg", "https://img/own.jpg"],
    ],
  );
});

test("the Podcast Index lookup reads the episode and reports failures without the keys", async () => {
  const requests = [];
  const errors = [];
  const responses = {
    1: { ok: true, json: async () => ({ status: "true", episode: piEpisode(1, 5) }) },
    2: { ok: false, status: 429 },
    3: { ok: true, json: async () => ({ status: "true", episode: [] }) },
  };
  const lookup = podcastIndexEpisodeLookup(KEYS, {
    fetchImpl: async (url, init) => {
      requests.push({ url, headers: init.headers });
      const id = Number(new URL(url).searchParams.get("id"));
      if (id === 4) throw Object.assign(new Error("secret in message FAKEKEY"), { name: "TimeoutError" });
      return responses[id];
    },
    onError: (id, reason) => errors.push([id, reason]),
  });
  assert.equal((await lookup(1)).title, "Episode 1");
  assert.equal(await lookup(2), null);
  assert.equal(await lookup(3), null);
  assert.equal(await lookup(4), null);
  assert.equal(requests[0].url, "https://api.podcastindex.org/api/1.0/episodes/byid?id=1&fulltext=");
  assert.equal(requests[0].headers["X-Auth-Key"], "FAKEKEY");
  assert.deepEqual(errors, [
    [2, "HTTP 429"],
    [3, "no title or audio link"],
    [4, "TimeoutError"],
  ]);
});

test("a chart too large to store loses its longest descriptions first, and nothing else", () => {
  const entry = (id, description) => ({
    ...ranked(id, 5, 10),
    episode: episodeMetadataFrom(piEpisode(id, 5, { description })),
    checked_at: NOW.getTime(),
  });
  const entries = [entry(1, "ق".repeat(400)), entry(2, "ق".repeat(3000)), entry(3, "ق".repeat(1500)), entry(4, undefined)];
  assert.equal(fitChartSize(entries, 1024 * 1024), entries, "a chart that fits is returned as it is");

  const bytes = (list) => Buffer.byteLength(JSON.stringify(list), "utf8");
  const limit = bytes(entries) - 4000;
  const fitted = fitChartSize(entries, limit);
  assert.equal(bytes(fitted) <= limit, true);
  assert.deepEqual(
    fitted.map((e) => "description" in e.episode),
    [true, false, true, false],
    "only the longest was needed",
  );
  assert.deepEqual(fitted.map((e) => e.episode_id), ["e-1", "e-2", "e-3", "e-4"]);
  assert.equal("description" in entries[1].episode, true, "the input is not changed");
});
