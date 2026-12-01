/* Playoff-race analyzer: playoff and bye odds, seed odds and clinch/elimination
 * for the current Sleeper season's remaining regular-season games.
 *
 * Odds come from a Monte Carlo simulation. Each team's weekly score is drawn
 * from a normal distribution around its season scoring average, pulled toward
 * the league average by SHRINK_GAMES pseudo-games, with one league-wide spread.
 * Seeds go by record (ties count half a win), then points for.
 *
 * Clinch/elimination does not use the simulation. It enumerates every win/loss
 * outcome of the undecided games and assumes any tie in record could go either
 * way on points for, so "clinched" and "eliminated" are certain, not likely.
 *
 * Picks (from the predictor) are { "<week>:<matchup_id>": { winner, scores } }:
 * `winner` is a roster_id or null; `scores` maps roster_id -> entered points.
 * Two entered scores decide the game outright, including its points for. */
(function (root) {
  "use strict";

  const SHRINK_GAMES = 3;
  const MIN_SPREAD = 12;
  const DEFAULT_SPREAD = 25;
  const MAX_ENUMERATED_GAMES = 16;

  // Small, seedable PRNG so the same picks always give the same odds.
  function rng(seed) {
    let a = seed >>> 0;
    const uniform = () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    let spare = null;
    const normal = () => {
      if (spare !== null) {
        const s = spare;
        spare = null;
        return s;
      }
      let u = 0;
      while (u === 0) u = uniform();
      const v = uniform(),
        r = Math.sqrt(-2 * Math.log(u));
      spare = r * Math.sin(2 * Math.PI * v);
      return r * Math.cos(2 * Math.PI * v);
    };
    return { uniform, normal };
  }

  const num = (x) => {
    const v = Number(x);
    return Number.isFinite(v) ? v : null;
  };
  const pfOf = (r) =>
    (Number(r.settings?.fpts) || 0) + (Number(r.settings?.fpts_decimal) || 0) / 100;

  // The latest Sleeper season that still has regular-season games to play.
  function currentSeason(seasons) {
    return (seasons || [])
      .filter((s) => s.src !== "ESPN" && s.league?.status !== "complete")
      .sort((a, b) => String(b.league.season).localeCompare(String(a.league.season)))
      .find((s) => remainingGames(s).length);
  }

  function lastScoredWeek(s) {
    const leg = Number(s.league?.settings?.last_scored_leg);
    if (Number.isFinite(leg)) return leg;
    let last = 0;
    (s.weeks || []).forEach((wk, i) => {
      if ((wk || []).some((m) => Number(m.points) > 0)) last = i + 1;
    });
    return last;
  }

  function pairs(rows) {
    const groups = {};
    for (const m of rows || [])
      if (m.matchup_id != null) (groups[m.matchup_id] ??= []).push(m);
    return Object.entries(groups)
      .filter(([, p]) => p.length === 2)
      .map(([id, p]) => ({ matchupId: Number(id), a: p[0].roster_id, b: p[1].roster_id }))
      .sort((x, y) => x.matchupId - y.matchupId);
  }

  function remainingGames(s) {
    const start = Number(s.league?.settings?.playoff_week_start) || 15,
      last = lastScoredWeek(s),
      out = [];
    for (let week = last + 1; week < start; week++)
      for (const g of pairs(s.weeks?.[week - 1]))
        out.push({ key: `${week}:${g.matchupId}`, week, matchupId: g.matchupId, a: g.a, b: g.b });
    return out;
  }

  // Score model from completed regular-season weeks.
  function scoreModel(s, rosterIds) {
    const last = lastScoredWeek(s),
      start = Number(s.league?.settings?.playoff_week_start) || 15,
      scores = Object.fromEntries(rosterIds.map((r) => [r, []]));
    for (let week = 1; week <= Math.min(last, start - 1); week++)
      for (const m of s.weeks?.[week - 1] || []) {
        const p = num(m.points);
        if (p !== null && p > 0 && scores[m.roster_id]) scores[m.roster_id].push(p);
      }
    const all = Object.values(scores).flat(),
      leagueMean = all.length ? all.reduce((a, b) => a + b, 0) / all.length : 110;
    const mean = {};
    let ss = 0,
      dof = 0;
    for (const r of rosterIds) {
      const xs = scores[r],
        m = xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : leagueMean;
      mean[r] = (xs.length * m + SHRINK_GAMES * leagueMean) / (xs.length + SHRINK_GAMES);
      for (const x of xs) ss += (x - m) ** 2;
      dof += Math.max(xs.length - 1, 0);
    }
    const spread = dof > 0 ? Math.max(Math.sqrt(ss / dof), MIN_SPREAD) : DEFAULT_SPREAD;
    return { mean, spread, leagueMean, weeksUsed: Math.min(last, start - 1) };
  }

  // Order roster ids by record (ties = half a win), then points for.
  function rank(ids, wins, pf) {
    return ids.slice().sort((x, y) => wins[y] - wins[x] || pf[y] - pf[x]);
  }

  function normalizePick(pick, g) {
    const sa = num(pick?.scores?.[g.a]),
      sb = num(pick?.scores?.[g.b]);
    const winner = [g.a, g.b].includes(Number(pick?.winner)) ? Number(pick.winner) : null;
    return { sa, sb, winner, scored: sa !== null && sb !== null };
  }

  // With too many open games to enumerate, use simple bounds that are still
  // certain (they only miss cases that depend on who plays whom): a team is out
  // if enough teams already have more wins than its best possible total, and in
  // if too few teams can still reach its worst possible total.
  function boundStatus(ids, baseWins, games, decided, playoffTeams, byes) {
    const lo = { ...baseWins },
      hi = { ...baseWins };
    for (const g of games) {
      const d = decided[g.key];
      if (d === "tie") {
        for (const r of [g.a, g.b]) (lo[r] += 0.5), (hi[r] += 0.5);
      } else if (d != null) {
        lo[d] += 1;
        hi[d] += 1;
      } else {
        hi[g.a] += 1;
        hi[g.b] += 1;
      }
    }
    return Object.fromEntries(
      ids.map((r) => {
        const surelyAbove = ids.filter((o) => o !== r && lo[o] > hi[r]).length,
          canReach = ids.filter((o) => o !== r && hi[o] >= lo[r]).length;
        return [
          r,
          {
            clinchedPlayoffs: 1 + canReach <= playoffTeams,
            clinchedBye: byes > 0 && 1 + canReach <= byes,
            eliminated: 1 + surelyAbove > playoffTeams,
            byeEliminated: byes > 0 && 1 + surelyAbove > byes,
            bestSeed: 1 + surelyAbove,
            worstSeed: 1 + canReach,
          },
        ];
      }),
    );
  }

  // Exact clinch/elimination over every win/loss outcome of undecided games.
  function clinchStatus(ids, baseWins, games, decided, playoffTeams, byes, exactPf) {
    const open = games.filter((g) => !decided[g.key]);
    if (open.length > MAX_ENUMERATED_GAMES) return boundStatus(ids, baseWins, games, decided, playoffTeams, byes);
    const worst = Object.fromEntries(ids.map((r) => [r, 0])),
      best = Object.fromEntries(ids.map((r) => [r, Infinity]));
    const wins = { ...baseWins };
    for (const g of games) {
      const d = decided[g.key];
      if (!d) continue;
      if (d === "tie") {
        wins[g.a] += 0.5;
        wins[g.b] += 0.5;
      } else wins[d] += 1;
    }
    for (let mask = 0; mask < 1 << open.length; mask++) {
      const w = { ...wins };
      open.forEach((g, i) => (w[mask & (1 << i) ? g.a : g.b] += 1));
      for (const r of ids) {
        let above = 0,
          level = 0;
        for (const o of ids) {
          if (o === r) continue;
          if (w[o] > w[r]) above++;
          else if (w[o] === w[r]) {
            if (!exactPf) level++;
            else if (exactPf[o] > exactPf[r]) above++;
          }
        }
        worst[r] = Math.max(worst[r], 1 + above + level);
        best[r] = Math.min(best[r], 1 + above);
      }
    }
    return Object.fromEntries(
      ids.map((r) => [
        r,
        {
          clinchedPlayoffs: worst[r] <= playoffTeams,
          clinchedBye: byes > 0 && worst[r] <= byes,
          eliminated: best[r] > playoffTeams,
          byeEliminated: byes > 0 && best[r] > byes,
          bestSeed: best[r],
          worstSeed: worst[r],
        },
      ]),
    );
  }

  function analyze(seasons, { picks = {}, sims = 20000, seed = 20261 } = {}) {
    const s = currentSeason(seasons);
    if (!s) return null;
    const settings = s.league.settings || {},
      rosters = (s.rosters || []).filter((r) => r.roster_id != null),
      ids = rosters.map((r) => r.roster_id),
      owner = Object.fromEntries(rosters.map((r) => [r.roster_id, r.owner_id ?? null])),
      playoffTeams = Math.min(Number(settings.playoff_teams) || 6, ids.length),
      bracketSize = 2 ** Math.ceil(Math.log2(Math.max(playoffTeams, 1))),
      byes = playoffTeams > 1 ? bracketSize - playoffTeams : 0,
      median = Number(settings.league_average_match) === 1,
      games = remainingGames(s),
      model = scoreModel(s, ids);

    const baseWins = {},
      basePf = {},
      record = {};
    for (const r of rosters) {
      const w = Number(r.settings?.wins) || 0,
        l = Number(r.settings?.losses) || 0,
        t = Number(r.settings?.ties) || 0;
      baseWins[r.roster_id] = w + t / 2;
      basePf[r.roster_id] = pfOf(r);
      record[r.roster_id] = { w, l, t };
    }

    const plan = games.map((g) => ({ ...g, pick: normalizePick(picks[g.key], g) }));
    const decided = {};
    for (const g of plan) {
      const p = g.pick;
      if (p.scored) decided[g.key] = p.sa === p.sb ? "tie" : p.sa > p.sb ? g.a : g.b;
      else if (p.winner !== null) decided[g.key] = p.winner;
    }
    const allScored = plan.every((g) => g.pick.scored);

    // --- simulation ---
    const R = rng(seed),
      n = ids.length,
      seedCount = Object.fromEntries(ids.map((r) => [r, new Array(n).fill(0)])),
      winSum = Object.fromEntries(ids.map((r) => [r, 0])),
      pfSum = Object.fromEntries(ids.map((r) => [r, 0]));
    const draw = (r) => model.mean[r] + model.spread * R.normal();
    const runs = allScored && !median ? 1 : Math.max(1, Math.floor(sims));
    const byWeek = {};
    for (const g of plan) (byWeek[g.week] ??= []).push(g);
    for (let k = 0; k < runs; k++) {
      const wins = { ...baseWins },
        pf = { ...basePf };
      for (const week of Object.keys(byWeek)) {
        const weekScores = [];
        for (const g of byWeek[week]) {
          const p = g.pick;
          let sa = p.sa,
            sb = p.sb;
          if (sa === null && sb === null) {
            sa = draw(g.a);
            sb = draw(g.b);
            if (p.winner !== null && (p.winner === g.a) !== sa > sb) [sa, sb] = [sb, sa];
          } else if (sa === null || sb === null) {
            const fixedA = sa !== null;
            let other = draw(fixedA ? g.b : g.a);
            if (p.winner !== null) {
              const fixed = fixedA ? sa : sb,
                otherWins = p.winner === (fixedA ? g.b : g.a);
              for (let i = 0; i < 30 && otherWins !== other > fixed; i++)
                other = draw(fixedA ? g.b : g.a);
              if (otherWins !== other > fixed) other = fixed + (otherWins ? 0.01 : -0.01);
            }
            if (fixedA) sb = other;
            else sa = other;
          }
          pf[g.a] += sa;
          pf[g.b] += sb;
          if (sa > sb) wins[g.a] += 1;
          else if (sb > sa) wins[g.b] += 1;
          else {
            wins[g.a] += 0.5;
            wins[g.b] += 0.5;
          }
          weekScores.push([g.a, sa], [g.b, sb]);
        }
        if (median && weekScores.length) {
          const sorted = weekScores.map((x) => x[1]).sort((a, b) => a - b),
            mid = sorted.length / 2,
            cut = sorted.length % 2 ? sorted[Math.floor(mid)] : (sorted[mid - 1] + sorted[mid]) / 2;
          for (const [r, sc] of weekScores) if (sc > cut) wins[r] += 1;
            else if (sc === cut) wins[r] += 0.5;
        }
      }
      rank(ids, wins, pf).forEach((r, i) => seedCount[r][i]++);
      for (const r of ids) {
        winSum[r] += wins[r] - baseWins[r];
        pfSum[r] += pf[r];
      }
    }

    // Exact PF is known only when every remaining game has both scores entered.
    const exactPf = allScored && !median ? Object.fromEntries(ids.map((r) => [r, pfSum[r]])) : null;
    const status = median
      ? null
      : clinchStatus(ids, baseWins, games, decided, playoffTeams, byes, exactPf);

    const teams = ids.map((r) => {
      const dist = seedCount[r].map((c) => (100 * c) / runs),
        avgSeed = dist.reduce((a, p, i) => a + (p / 100) * (i + 1), 0);
      return {
        rosterId: r,
        uid: owner[r],
        record: record[r],
        pf: basePf[r],
        mean: model.mean[r],
        remaining: games.filter((g) => g.a === r || g.b === r).length,
        expWins: winSum[r] / runs,
        expPf: pfSum[r] / runs,
        playoffPct: dist.slice(0, playoffTeams).reduce((a, b) => a + b, 0),
        byePct: dist.slice(0, byes).reduce((a, b) => a + b, 0),
        avgSeed,
        seedPct: dist,
        status: status ? status[r] : null,
      };
    });
    teams.sort((a, b) => a.avgSeed - b.avgSeed || b.playoffPct - a.playoffPct);

    return {
      season: String(s.league.season),
      leagueId: String(s.league.league_id ?? ""),
      playoffTeams,
      byes,
      median,
      completedThrough: lastScoredWeek(s),
      weeks: [...new Set(games.map((g) => g.week))],
      games: plan.map((g) => ({
        key: g.key,
        week: g.week,
        matchupId: g.matchupId,
        a: { rosterId: g.a, uid: owner[g.a], mean: model.mean[g.a] },
        b: { rosterId: g.b, uid: owner[g.b], mean: model.mean[g.b] },
        winner: decided[g.key] ?? null,
        scores: { [g.a]: g.pick.sa, [g.b]: g.pick.sb },
      })),
      picksUsed: Object.keys(decided).length,
      final: allScored && !median,
      sims: runs,
      model: { spread: model.spread, leagueMean: model.leagueMean, shrinkGames: SHRINK_GAMES, weeksUsed: model.weeksUsed },
      teams,
    };
  }

  const api = { analyze, currentSeason, remainingGames };
  if (typeof module !== "undefined") module.exports = api;
  root.PlayoffRace = api;
})(typeof window !== "undefined" ? window : globalThis);
