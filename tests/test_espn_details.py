import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from fetch_espn_details import bootstrap_season, credentials, normalize_lineup, normalize_transaction, playoff_tiers


class ESPNImportTests(unittest.TestCase):
    def test_bootstrap_fresh_checkout_and_preserve_enriched_files(self):
        record = {'wins': 1, 'losses': 0, 'ties': 0, 'pointsFor': 101.25, 'pointsAgainst': 90.5}
        raw = {'seasonId': 2024, 'id': 123,
               'settings': {'name': 'Test', 'scheduleSettings': {'matchupPeriods': {'1': [1], '2': [2]}, 'matchupPeriodCount': 1, 'playoffTeamCount': 2}},
               'status': {'isActive': True, 'latestScoringPeriod': 3, 'finalScoringPeriod': 2},
               'teams': [{'id': i, 'owners': [str(i)], 'playoffSeed': i, 'rankCalculatedFinal': i, 'record': {'overall': record}} for i in (1, 2)],
               'members': [{'id': str(i), 'firstName': 'Manager', 'lastName': str(i)} for i in (1, 2)],
               'schedule': [{'id': 7, 'matchupPeriodId': 1, 'home': {'teamId': 1, 'totalPoints': 101.25}, 'away': {'teamId': 2, 'totalPoints': 90.5}}]}
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory) / 'data_espn' / '2024'
            bootstrap_season(raw, folder)
            league = json.loads((folder / 'league.json').read_text())
            self.assertEqual(league['status'], 'complete')
            self.assertEqual(league['settings']['playoff_week_start'], 2)
            self.assertEqual(json.loads((folder / 'winners_bracket.json').read_text())[0]['w'], 1)
            self.assertEqual(json.loads((folder / 'rosters.json').read_text())[0]['settings']['fpts_decimal'], 25)
            matchup = folder / 'matchups_week_1.json'
            matchup.write_text('[{"enriched": true}]')
            bootstrap_season(raw, folder)
            self.assertEqual(json.loads(matchup.read_text()), [{'enriched': True}])
            self.assertEqual(len(json.loads((folder.parent / 'seasons.json').read_text())), 1)

    def test_lineup_namespaces_ids_and_excludes_bench(self):
        lineup = [SimpleNamespace(playerId=42, slot_position='RB', points=15),
                  SimpleNamespace(playerId=99, slot_position='BE', points=20)]
        result = normalize_lineup(lineup)
        self.assertEqual(result['starters'], ['espn:42'])
        self.assertEqual(result['players_points']['espn:99'], 20)

    def test_trade_and_incomplete_details(self):
        raw = {'id': 7, 'type': 'TRADE_ACCEPT', 'status': 'EXECUTED',
               'scoringPeriodId': 4, 'items': [{'playerId': 42, 'fromTeamId': 1, 'toTeamId': 2}]}
        result = normalize_transaction(raw)
        self.assertEqual(result['adds'], {'espn:42': 2})
        self.assertEqual(result['drops'], {'espn:42': 1})
        self.assertFalse(result['details_incomplete'])
        self.assertTrue(normalize_transaction(dict(raw, items=[]))['details_incomplete'])
        self.assertIsNone(normalize_transaction(dict(raw, status='PENDING')))

    def test_missing_credentials_fail_without_printing_values(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'secrets.json'
            path.write_text(json.dumps({'espn_s2': 'sensitive-test-value', 'SWID': ''}))
            with self.assertRaises(SystemExit) as error:
                credentials(path)
            self.assertNotIn('sensitive-test-value', str(error.exception))

    def test_two_week_playoff_rounds_without_espn_tiers(self):
        # The 2023 league: four playoff teams, rounds over weeks 15-16 and 17-18,
        # and no playoffTierType from ESPN. Week 15 alone went to team 3, but
        # team 1 won the semifinal on the two-week total.
        record = {'wins': 1, 'losses': 0, 'ties': 0, 'pointsFor': 100.0, 'pointsAgainst': 90.0}
        def match(i, period, home, away, hp, ap, weeks):
            return {'id': i, 'matchupPeriodId': period,
                    'home': {'teamId': home, 'totalPoints': hp, 'pointsByScoringPeriod': {str(w): hp / 2 + (1 if w == weeks[0] and home == 3 else 0) for w in weeks}},
                    'away': {'teamId': away, 'totalPoints': ap, 'pointsByScoringPeriod': {str(w): ap / 2 for w in weeks}}}
        schedule = [match(71, 15, 6, 4, 228.0, 199.0, [15, 16]), match(72, 15, 3, 1, 262.0, 276.0, [15, 16]),
                    match(76, 16, 6, 1, 243.0, 382.0, [17, 18]), match(77, 16, 3, 4, 258.0, 239.0, [17, 18]),
                    match(78, 16, 7, 8, 145.0, 253.0, [17, 18])]
        periods = {str(p): [p] for p in range(1, 15)}
        periods.update({'15': [15, 16], '16': [17, 18]})
        teams = [{'id': i, 'owners': [str(i)], 'playoffSeed': seed, 'rankCalculatedFinal': seed, 'record': {'overall': record}}
                 for i, seed in ((6, 1), (3, 2), (1, 3), (4, 4), (7, 5), (8, 6))]
        raw = {'seasonId': 2023, 'id': 350459745,
               'settings': {'name': 'Tesla', 'scheduleSettings': {'matchupPeriods': periods, 'matchupPeriodCount': 14, 'playoffTeamCount': 4}},
               'status': {'latestScoringPeriod': 19, 'finalScoringPeriod': 18},
               'teams': teams, 'members': [{'id': str(t['id'])} for t in teams], 'schedule': schedule}
        self.assertEqual(playoff_tiers(schedule, 14, [6, 3, 1, 4]),
                         {71: 'WINNERS_BRACKET', 72: 'WINNERS_BRACKET', 76: 'WINNERS_BRACKET',
                          77: 'WINNERS_CONSOLATION_LADDER', 78: 'LOSERS_CONSOLATION_LADDER'})
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory) / 'data_espn' / '2023'
            bootstrap_season(raw, folder)
            bracket = json.loads((folder / 'winners_bracket.json').read_text())
            self.assertEqual([(g['r'], g['w'], g['l'], g.get('p')) for g in bracket],
                             [(1, 6, 4, None), (1, 1, 3, None), (2, 1, 6, 1)])
            week15 = json.loads((folder / 'matchups_week_15.json').read_text())
            self.assertTrue(all(r['round_weeks'] == [15, 16] and r['bracket'] in ('WINNERS_BRACKET',) for r in week15))
            week17 = json.loads((folder / 'matchups_week_17.json').read_text())
            self.assertEqual({r['bracket'] for r in week17}, {'WINNERS_BRACKET', 'WINNERS_CONSOLATION_LADDER', 'LOSERS_CONSOLATION_LADDER'})


if __name__ == '__main__':
    unittest.main()
