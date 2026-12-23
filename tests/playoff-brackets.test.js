const test = require("node:test");
const assert = require("node:assert/strict");
const { playoffBrackets, analyze } = require("../league-stats");
global.window = globalThis;
require("../league-data.js");
const seasons = window.LEAGUE_SNAPSHOT;
const names = analyze(seasons).names;
const B = playoffBrackets(seasons);
const by = (label) => B.find((b) => b.season === label);
const line = (g) => g.teams.map((t) => [t.seed, t.uid == null ? null : names[t.uid], t.pts]);

test("brackets cover every saved season, newest first", () => {
  assert.deepEqual(
    B.map((b) => b.season),
    ["2026 (Sleeper)", "2025 (Sleeper)", "2024 (ESPN)", "2023 (ESPN)"],
  );
});

test("Sleeper bracket: seeds, scores, placements and champion match the platform bracket", () => {
  const b = by("2025 (Sleeper)");
  assert.deepEqual(b.rounds.map((r) => r.title), ["Quarterfinals", "Semifinals", "Championship"]);
  assert.deepEqual(line(b.rounds[2].games[0]), [
    [1, "Ekaansh", 119.3],
    [3, "Safwan", 116.32],
  ]);
  assert.equal(names[b.champion], "Ekaansh");
  assert.equal(names[b.runnerUp], "Safwan");
  assert.deepEqual(b.placements.map((g) => [g.place, names[g.winner]]), [
    [3, "Sathkrith"],
    [5, "Ani"],
  ]);
});

test("ESPN bracket is rebuilt from weekly rows when the saved bracket holds only the final", () => {
  const b = by("2024 (ESPN)");
  assert.deepEqual(
    b.rounds.map((r) => r.games.length),
    [2, 2, 1],
  );
  assert.deepEqual(b.rounds[0].games.map(line), [
    [
      [4, "Shravan", 178.9],
      [5, "Neil", 156.48],
    ],
    [
      [3, "Rafael", 152.08],
      [6, "Kaushal", 149],
    ],
  ]);
  assert.equal(names[b.champion], "Ani");
  // A later consolation rematch of two first-round losers is not a placement game.
  assert.deepEqual(b.placements.map((g) => [g.place, g.weeks]), [
    [3, [17]],
    [5, [16]],
  ]);
});

test("a two-week ESPN round is one game on its combined score", () => {
  const b = by("2023 (ESPN)");
  const final = b.rounds.at(-1).games[0];
  assert.deepEqual(final.weeks, [17, 18]);
  assert.deepEqual(line(final), [
    [1, "Ekaansh", 242.96],
    [3, "Rafael", 382],
  ]);
  assert.equal(names[b.champion], "Rafael");
});

test("an unfinished bracket fills known slots but leaves unplayed games unscored", () => {
  const b = by("2026 (Sleeper)");
  const [qf, sf, final] = b.rounds;
  assert.deepEqual(qf.games.map((g) => names[g.winner]), ["Rafael", "Ani"]);
  // The saved bracket has not advanced yet; first-round winners still fill
  // the semifinal slots, in bracket order.
  assert.deepEqual(sf.games.map(line), [
    [
      [1, "Koji", null],
      [4, "Rafael", null],
    ],
    [
      [2, "Winston", null],
      [6, "Ani", null],
    ],
  ]);
  assert.ok(sf.games.every((g) => g.winner === null));
  assert.deepEqual(line(final.games[0]), [
    [null, null, null],
    [null, null, null],
  ]);
  assert.equal(b.champion, null);
});
