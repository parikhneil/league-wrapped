const test = require("node:test");
const assert = require("node:assert/strict");
const PlayoffRace = require("../playoff-race.js");

// The league after Week 12 of 2026: record and points for, plus the Week 13
// and Week 14 schedule. roster_id -> [name, wins, losses, pf].
const TEAMS = {
  1: ["Neil", 6, 6, 1420.0],
  2: ["Saf", 6, 6, 1373.26],
  3: ["Winston", 7, 5, 1547.72],
  4: ["Sath", 8, 4, 1544.86],
  5: ["Ani", 7, 5, 1398.18],
  6: ["Abhi", 1, 11, 1216.2],
  7: ["Shravan", 4, 8, 1358.02],
  8: ["Raf", 7, 5, 1462.24],
  9: ["Arnav", 7, 5, 1433.62],
  10: ["Mayank", 4, 8, 1313.34],
  11: ["Koji", 9, 3, 1515.34],
  12: ["Eka", 6, 6, 1560.2],
};
const ID = Object.fromEntries(Object.entries(TEAMS).map(([id, t]) => [t[0], Number(id)]));
const WEEK13 = [["Neil", "Eka"], ["Saf", "Winston"], ["Sath", "Raf"], ["Ani", "Abhi"], ["Shravan", "Mayank"], ["Arnav", "Koji"]];
const WEEK14 = [["Neil", "Winston"], ["Saf", "Shravan"], ["Sath", "Koji"], ["Ani", "Mayank"], ["Abhi", "Raf"], ["Arnav", "Eka"]];

function season() {
  const weeks = Array.from({ length: 18 }, () => []);
  // Weeks 1-12 played: every team scores its season average each week.
  for (let w = 0; w < 12; w++)
    weeks[w] = Object.entries(TEAMS).map(([id, t], i) => ({
      roster_id: Number(id),
      matchup_id: Math.floor(i / 2) + 1,
      points: t[3] / 12,
    }));
  const schedule = (pairs) =>
    pairs.flatMap(([a, b], i) => [
      { roster_id: ID[a], matchup_id: i + 1, points: 0 },
      { roster_id: ID[b], matchup_id: i + 1, points: 0 },
    ]);
  weeks[12] = schedule(WEEK13);
  weeks[13] = schedule(WEEK14);
  weeks[14] = schedule(WEEK13); // playoff weeks are never part of the race
  return {
    src: "Sleeper",
    league: {
      league_id: "1381121078079795200",
      season: "2026",
      status: "in_season",
      settings: { playoff_week_start: 15, playoff_teams: 6, last_scored_leg: 12, league_average_match: 0 },
    },
    rosters: Object.entries(TEAMS).map(([id, t]) => ({
      roster_id: Number(id),
      owner_id: `u${id}`,
      settings: { wins: t[1], losses: t[2], ties: 0, fpts: Math.floor(t[3]), fpts_decimal: Math.round((t[3] % 1) * 100) },
    })),
    weeks,
  };
}

const key = (week, a) => {
  const list = week === 13 ? WEEK13 : WEEK14,
    i = list.findIndex((p) => p.includes(a));
  return `${week}:${i + 1}`;
};
const win = (week, winner) => ({ [key(week, winner)]: { winner: ID[winner] } });
const team = (r, name) => r.teams.find((t) => t.rosterId === ID[name]);

test("race covers only the remaining regular-season games", () => {
  const r = PlayoffRace.analyze([season()], { sims: 2000 });
  assert.deepEqual(r.weeks, [13, 14]);
  assert.equal(r.games.length, 12);
  assert.equal(r.playoffTeams, 6);
  assert.equal(r.byes, 2);
});

test("odds add up: six playoff spots and two byes in every simulation", () => {
  const r = PlayoffRace.analyze([season()], { sims: 4000 });
  const sum = (f) => r.teams.reduce((a, t) => a + f(t), 0);
  assert.ok(Math.abs(sum((t) => t.playoffPct) - 600) < 1e-6);
  assert.ok(Math.abs(sum((t) => t.byePct) - 200) < 1e-6);
  for (const t of r.teams) assert.ok(Math.abs(t.seedPct.reduce((a, b) => a + b, 0) - 100) < 1e-6);
  // Same picks and seed give the same odds.
  assert.deepEqual(PlayoffRace.analyze([season()], { sims: 4000 }).teams, r.teams);
});

test("clinch and elimination match the Week 13 scenarios", () => {
  const none = PlayoffRace.analyze([season()], { sims: 500 });
  assert.equal(team(none, "Koji").status.clinchedPlayoffs, true, "Koji has clinched");
  for (const n of ["Abhi", "Shravan", "Mayank"]) assert.equal(team(none, n).status.eliminated, true, n);
  assert.equal(team(none, "Neil").status.eliminated, false);

  // Neil is eliminated if he loses to Eka and Winston, Raf and Ani all win.
  const neilOut = PlayoffRace.analyze([season()], {
    sims: 500,
    picks: { ...win(13, "Eka"), ...win(13, "Winston"), ...win(13, "Raf"), ...win(13, "Ani") },
  });
  assert.equal(team(neilOut, "Neil").status.eliminated, true);
  assert.equal(team(neilOut, "Neil").playoffPct, 0);

  // Sath clinches with a win over Raf, which also knocks Raf out of the bye race.
  const sath = PlayoffRace.analyze([season()], { sims: 500, picks: win(13, "Sath") });
  assert.equal(team(sath, "Sath").status.clinchedPlayoffs, true);
  assert.equal(team(sath, "Raf").status.byeEliminated, true);

  // Koji clinches a bye with a win over Arnav.
  const koji = PlayoffRace.analyze([season()], { sims: 500, picks: win(13, "Koji") });
  assert.equal(team(koji, "Koji").status.clinchedBye, true);
  assert.equal(team(koji, "Koji").byePct, 100);
});

test("entering every score gives exact final standings", () => {
  const picks = {};
  for (const week of [13, 14])
    (week === 13 ? WEEK13 : WEEK14).forEach(([a, b], i) => {
      picks[`${week}:${i + 1}`] = { scores: { [ID[a]]: 120, [ID[b]]: 100 } };
    });
  const r = PlayoffRace.analyze([season()], { picks });
  assert.equal(r.final, true);
  assert.equal(r.sims, 1);
  // Home teams in the list won both weeks: Neil goes 8-6 with 1660 PF.
  const neil = team(r, "Neil");
  assert.equal(neil.expWins, 2);
  assert.equal(Math.round(neil.expPf * 100) / 100, 1660);
  for (const t of r.teams) assert.ok(t.playoffPct === 0 || t.playoffPct === 100);
  const seeds = r.teams.filter((t) => t.playoffPct === 100).map((t) => TEAMS[t.rosterId][0]);
  assert.equal(seeds.length, 6);
  assert.equal(seeds[0], "Sath", "Sath beats Raf and Koji to finish 10-4");
});

test("a winner pick is honored in every simulation", () => {
  const r = PlayoffRace.analyze([season()], { sims: 3000, picks: { ...win(13, "Abhi"), ...win(14, "Abhi") } });
  const abhi = team(r, "Abhi");
  assert.equal(abhi.expWins, 2);
  assert.equal(abhi.playoffPct, 0, "3-11 still misses");
});

test("no race once the regular season is over", () => {
  const s = season();
  s.league.settings.last_scored_leg = 14;
  assert.equal(PlayoffRace.analyze([s]), null);
  s.league.settings.last_scored_leg = 12;
  s.league.status = "complete";
  assert.equal(PlayoffRace.analyze([s]), null);
});

test("with too many open games to enumerate, certain bounds still mark the obvious cases", () => {
  const s = season();
  s.league.settings.last_scored_leg = 11; // three weeks left: 18 open games
  s.weeks[11] = s.weeks[12].map((m) => ({ ...m }));
  const r = PlayoffRace.analyze([s], { sims: 500 });
  assert.equal(r.games.length, 18);
  assert.equal(team(r, "Abhi").status.eliminated, true, "1-11 can reach 4 wins at most");
  assert.equal(team(r, "Neil").status.eliminated, false);
  assert.equal(team(r, "Koji").status.clinchedPlayoffs, false, "not provable from bounds alone");
});
