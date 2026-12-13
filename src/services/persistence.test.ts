import { migrateFromOldDatabase } from '../db/migration';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { addRxPlugin, createRxDatabase } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { RxDBMigrationSchemaPlugin } from 'rxdb/plugins/migration-schema';
import { getDatabase } from '../db';
import { tournamentSchema } from '../db/schemas/tournament';
import { playerSchema } from '../db/schemas/player';
import { playerGroupSchema } from '../db/schemas/playerGroup';
import type { DatabaseCollections, TournadoDatabase } from '../db';
import type { GroupsToBracketTournament, PlayerGroup } from '../types';
import { Format, ScoreMode, BracketType } from '../types';
import { createTournament, getTournament, renameTournament } from './tournamentService';
import { recordScore, clearScore, saveMatchChange, HistoryConfirmationRequiredError } from './matchService';
import { createPlayer, updatePlayer, getPlayerProfile } from './playerService';
import {
  createPlayerGroup,
  deletePlayerGroup,
  listPlayerGroups,
  reorderPlayerGroups,
} from './playerGroupService';
import { buildExportPayload, parseExportFile, importPayload } from '../utils/dataPortability';
import { buildGroupStagePlayoffs } from '../utils/groupStageUtils';
import type { MatchChange } from '../utils/matchChanges';
import { planMatchChange } from '../utils/matchChanges';
import { hasPlayoffMismatch } from '../utils/playoffLifecycle';
import { generateNextRound } from './swissService';
import { canGenerateNextSwissRound, isSwissTournamentComplete } from '../utils/swissUtils';
import { generatePlayoffs, getAdvancers, updateGroupStageSettings, PlayoffSettingsLockedError } from './groupStageService';

vi.mock('../db', () => ({ getDatabase: vi.fn() }));
let db: TournadoDatabase;
beforeAll(async () => {
  addRxPlugin(RxDBMigrationSchemaPlugin);
  db = await createRxDatabase<DatabaseCollections>({
    name: 'testcorrections',
    storage: getRxStorageMemory(),
    multiInstance: false,
  });
  await db.addCollections({
    tournaments: { schema: tournamentSchema },
    players: { schema: playerSchema },
    playerGroups: {
      schema: playerGroupSchema,
      migrationStrategies: { 1: (doc: PlayerGroup): PlayerGroup => doc },
    },
  });
  vi.mocked(getDatabase).mockResolvedValue(db);
});
afterAll(async () => {
  await db.remove();
});
const names = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].map((name) => ({
  name,
}));

async function legacyPlayoffTournament(): Promise<GroupsToBracketTournament> {
  const tournament = await createTournament({ name: 'Legacy Playoff', format: Format.GROUPS_TO_BRACKET,
    players: names.slice(0, 4), groupCount: 2, qualifiers: [1, 1], consolation: true });
  if (tournament.format !== Format.GROUPS_TO_BRACKET) throw new Error('Wrong format');
  for (const group of tournament.groupStage.groups) {
    for (const match of group.schedule.rounds.flatMap((round) => round.matches)) {
      match.winnerId = match.player1Id;
      match.scores = [[3, 0]];
    }
  }
  tournament.groupStageBrackets = buildGroupStagePlayoffs(tournament.groupStage, tournament.players);
  tournament.groupStagePlayoffs = null;
  return tournament;
}

describe('persistent tournament operations', () => {
  it('reads legacy Playoff without rewriting it, then normalizes the latest score transaction', async () => {
    const legacy = await legacyPlayoffTournament();
    await db.tournaments.upsert(legacy);
    const read = await getTournament(legacy.id);
    if (read.format !== Format.GROUPS_TO_BRACKET) throw new Error('Wrong format');
    expect(read.groupStagePlayoffs).toEqual(legacy.groupStageBrackets);
    expect(read.groupStageBrackets).toBeNull();
    expect((await db.tournaments.findOne(legacy.id).exec())!.toMutableJSON()).toMatchObject({ groupStagePlayoffs: null });
    const match = legacy.groupStageBrackets!.mainBracket!.rounds[0]![0]!;
    const saved = await recordScore(legacy.id, match.id, [[3, 0]], false, undefined, 'mainBracket');
    if (saved.format !== Format.GROUPS_TO_BRACKET) throw new Error('Wrong format');
    expect(saved.groupStageBrackets).toBeNull();
    expect(saved.groupStagePlayoffs!.mainBracket!.rounds[0]![0]!.winnerId).toBe(match.player1Id);
    expect(saved.groupStagePlayoffs!.consolationBracket).toEqual(legacy.groupStageBrackets!.consolationBracket);
    expect((await getTournament(legacy.id))).toEqual(saved);
  });

  it('normalizes existing legacy Playoff during generation without replacing its draw', async () => {
    const legacy = await legacyPlayoffTournament();
    await db.tournaments.upsert(legacy);
    const generated = await generatePlayoffs(legacy.id);
    if (generated.format !== Format.GROUPS_TO_BRACKET) throw new Error('Wrong format');
    expect(generated.groupStagePlayoffs).toEqual(legacy.groupStageBrackets);
    expect(generated.groupStageBrackets).toBeNull();
    await updateGroupStageSettings(legacy.id, { qualifiers: [1, 1], bracketType: BracketType.DOUBLE_ELIM });
    const changed = await getTournament(legacy.id);
    if (changed.format !== Format.GROUPS_TO_BRACKET) throw new Error('Wrong format');
    expect(changed.groupStagePlayoffs).toBeNull();
    expect(changed.groupStageBrackets).toBeNull();
  });

  it('exports canonical copies and validates legacy imports before normalization', async () => {
    const legacy = await legacyPlayoffTournament();
    await db.tournaments.upsert(legacy);
    const payload = await buildExportPayload(new Set([legacy.id]), new Set(), new Set());
    const exported = payload.tournaments.find((tournament) => tournament.id === legacy.id);
    expect(exported).toMatchObject({ groupStagePlayoffs: legacy.groupStageBrackets, groupStageBrackets: null });
    const imported = { ...legacy, id: crypto.randomUUID() };
    await importPayload({ version: 4, exportedAt: '', tournaments: [imported], players: [], groups: [] });
    const stored = (await db.tournaments.findOne(imported.id).exec())!.toMutableJSON();
    expect(stored).toMatchObject({ groupStagePlayoffs: legacy.groupStageBrackets, groupStageBrackets: null });
    expect(imported.groupStagePlayoffs).toBeNull();
  });

  it('preserves independent concurrent edits and updates completion', async () => {
    const tournament = await createTournament({
      name: 'Concurrent',
      format: Format.ROUND_ROBIN,
      players: names.slice(0, 3),
    });
    if (tournament.format !== Format.ROUND_ROBIN)
      throw new Error('Wrong fixture format');
    const matches = tournament.schedule.rounds.flatMap((r) => r.matches);
    await Promise.all([
      recordScore(tournament.id, matches[0]!.id, [[3, 0]]),
      recordScore(tournament.id, matches[1]!.id, [[3, 0]]),
      renameTournament(tournament.id, 'Renamed'),
    ]);
    const doc = await db.tournaments.findOne(tournament.id).exec();
    const saved = doc!.toMutableJSON();
    expect(saved.name).toBe('Renamed');
    if (saved.format !== Format.ROUND_ROBIN) throw new Error('Wrong format');
    expect(
      saved.schedule.rounds.flatMap((r) => r.matches).filter((m) => m.winnerId),
    ).toHaveLength(2);
    const completed = await recordScore(tournament.id, matches[2]!.id, [
      [3, 0],
    ]);
    expect(completed.completedAt).toBeTruthy();
    const cleared = await clearScore(tournament.id, matches[2]!.id);
    expect(cleared.completedAt).toBeNull();
  });

  it.each(['legacy', 'balanced'] as const)('preserves %s playoff slots across persistence, imports and group score corrections', async (layout) => {
    let tournament = await createTournament({
      name: 'Seed compatibility', format: Format.GROUPS_TO_BRACKET,
      players: Array.from({ length: 16 }, (_, i) => ({ name: `Seed ${i + 1}` })),
      groupCount: 4, qualifiers: [2, 2, 2, 2],
    });
    if (tournament.format !== Format.GROUPS_TO_BRACKET) throw new Error('Wrong format');
    for (const group of tournament.groupStage.groups) {
      for (const match of group.schedule.rounds.flatMap((round) => round.matches)) {
        // Reverse the initial ranking so playoff seeding must follow earned group placements.
        const firstWins = group.playerIds.indexOf(match.player1Id!) > group.playerIds.indexOf(match.player2Id!);
        await recordScore(tournament.id, match.id, firstWins ? [[3, 0]] : [[0, 3]], false, group.id);
      }
    }
    tournament = await generatePlayoffs(tournament.id);
    if (tournament.format !== Format.GROUPS_TO_BRACKET) throw new Error('Wrong format');
    const bracket = tournament.groupStagePlayoffs!.mainBracket!;
    expect(bracket.seeding).toBe('balanced');
    if (layout === 'legacy') {
      const { mainWithLucky } = await getAdvancers(tournament.id);
      const legacySeeds = [[0, 7], [2, 5], [1, 6], [3, 4]];
      for (const [index, match] of bracket.rounds[0]!.entries()) {
        match.player1Id = mainWithLucky[legacySeeds[index]![0]!]!.id;
        match.player2Id = mainWithLucky[legacySeeds[index]![1]!]!.id;
      }
      delete bracket.seeding;
      await db.tournaments.upsert(tournament);
    }
    const first = bracket.rounds[0]![0]!;
    const played = await recordScore(tournament.id, first.id, [[3, 0]], false, undefined, 'mainBracket');
    await importPayload({ version: 4, exportedAt: '', tournaments: [played], players: [], groups: [] });
    if (played.format !== Format.GROUPS_TO_BRACKET) throw new Error('Wrong format');
    const group = played.groupStage.groups[0]!;
    const match = group.schedule.rounds[0]!.matches[0]!;
    const corrected = await recordScore(played.id, match.id,
      match.winnerId === match.player1Id ? [[3, 1]] : [[1, 3]], false, group.id);
    if (corrected.format !== Format.GROUPS_TO_BRACKET) throw new Error('Wrong format');
    expect(corrected.groupStagePlayoffs).toEqual(played.groupStagePlayoffs);
  });

  it('rechecks confirmation against concurrent score edits before deleting results', async () => {
    let tournament = await createTournament({ name: 'Confirm current history', format: Format.SINGLE_ELIM, players: names.slice(0, 4) });
    if (tournament.format !== Format.SINGLE_ELIM) throw new Error('Wrong format');
    const first = tournament.bracket.rounds[0]![0]!;
    for (const match of tournament.bracket.rounds[0]!) await recordScore(tournament.id, match.id, [[3, 0]]);
    tournament = (await db.tournaments.findOne(tournament.id).exec())!.toMutableJSON();
    if (tournament.format !== Format.SINGLE_ELIM) throw new Error('Wrong format');
    const final = tournament.bracket.rounds[1]![0]!;
    tournament = await recordScore(tournament.id, final.id, [[3, 0]]);
    const change = { type: 'score', matchId: first.id, scores: [[0, 3]], walkover: false } satisfies MatchChange;
    const preview = planMatchChange(tournament, change).impact;
    expect(preview.deletedResults).toHaveLength(1);
    const concurrent = await recordScore(tournament.id, final.id, [[3, 1]]);
    await expect(saveMatchChange(tournament.id, change, preview.token)).rejects.toThrow(HistoryConfirmationRequiredError);
    expect((await db.tournaments.findOne(tournament.id).exec())!.toMutableJSON()).toEqual(concurrent);
    const fresh = planMatchChange(concurrent, change).impact;
    expect(fresh.deletedResults[0]!.match.scores).toEqual([[3, 1]]);
    const saved = await saveMatchChange(tournament.id, change, fresh.token);
    if (saved.format !== Format.SINGLE_ELIM) throw new Error('Wrong format');
    expect(saved.bracket.rounds[0]![0]!.winnerId).toBe(first.player2Id);
    expect(saved.bracket.rounds[1]![0]!.scores).toEqual([]);
    expect(saved.completedAt).toBeNull();
  });

  it('updates group advancers atomically and rejects changes to played playoff slots', async () => {
    let tournament = await createTournament({
      name: 'Atomic groups', format: Format.GROUPS_TO_BRACKET,
      players: names.slice(0, 4), groupCount: 2, qualifiers: [1, 1],
    });
    if (tournament.format !== Format.GROUPS_TO_BRACKET) throw new Error('Wrong format');
    for (const group of tournament.groupStage.groups) {
      for (const match of group.schedule.rounds.flatMap((r) => r.matches)) {
        await recordScore(tournament.id, match.id, [[3, 0]], false, group.id);
      }
    }
    tournament = await generatePlayoffs(tournament.id);
    if (tournament.format !== Format.GROUPS_TO_BRACKET) throw new Error('Wrong format');
    const group = tournament.groupStage.groups[0]!;
    const match = group.schedule.rounds[0]!.matches[0]!;
    tournament = await recordScore(tournament.id, match.id, [[0, 3]], false, group.id);
    if (tournament.format !== Format.GROUPS_TO_BRACKET) throw new Error('Wrong format');
    const final = tournament.groupStagePlayoffs!.mainBracket!.rounds[0]![0]!;
    expect([final.player1Id, final.player2Id]).toContain(match.player2Id);
    expect([final.player1Id, final.player2Id]).not.toContain(match.player1Id);
    await recordScore(tournament.id, final.id, [[3, 0]], false, undefined, 'mainBracket');
    const doc = (await db.tournaments.findOne(tournament.id).exec())!;
    const before = doc.toMutableJSON();
    await expect(recordScore(tournament.id, match.id, [[3, 0]], false, group.id))
      .rejects.toThrow(HistoryConfirmationRequiredError);
    await expect(clearScore(tournament.id, match.id, group.id))
      .rejects.toThrow(HistoryConfirmationRequiredError);
    expect((await db.tournaments.findOne(tournament.id).exec())!.toMutableJSON()).toEqual(before);
    const unchanged = await recordScore(tournament.id, match.id, [[1, 3]], false, group.id);
    const change = { type: 'score', matchId: match.id, scores: [[3, 0]], walkover: false, groupId: group.id } satisfies MatchChange;
    const impact = planMatchChange(unchanged, change).impact;
    const confirmed = await saveMatchChange(tournament.id, change, impact.token);
    if (confirmed.format !== Format.GROUPS_TO_BRACKET) throw new Error('Wrong format');
    const replayedFinal = confirmed.groupStagePlayoffs!.mainBracket!.rounds[0]![0]!;
    expect([replayedFinal.player1Id, replayedFinal.player2Id]).toContain(match.player1Id);
    expect(replayedFinal.winnerId).toBeNull();
  });

  it('reseeds playoffs when a same-winner group correction flips the tiebreak', async () => {
    let tournament = await createTournament({
      name: 'Tiebreak reseed', format: Format.GROUPS_TO_BRACKET,
      players: names.slice(0, 3), groupCount: 1, qualifiers: [2], scoringMode: ScoreMode.SETS,
    });
    if (tournament.format !== Format.GROUPS_TO_BRACKET) throw new Error('Wrong format');
    const group = tournament.groupStage.groups[0]!;
    const [a = '', b = '', c = ''] = group.playerIds;
    const matches = group.schedule.rounds.flatMap((round) => round.matches);
    // Scores a winner-loser result in the match between the two players.
    const score = (winner: string, loser: string, sets: [number, number]): ReturnType<typeof recordScore> => {
      const match = matches.find((m) => [m.player1Id, m.player2Id].includes(winner) && [m.player1Id, m.player2Id].includes(loser))!;
      return recordScore(tournament.id, match.id, [match.player1Id === winner ? sets : [sets[1], sets[0]]], false, group.id);
    };
    // A three-way cycle on wins, so set difference decides: A +2, B 0, C -2.
    await score(a, b, [3, 0]);
    await score(b, c, [3, 0]);
    await score(c, a, [3, 2]);
    tournament = await generatePlayoffs(tournament.id);
    if (tournament.format !== Format.GROUPS_TO_BRACKET) throw new Error('Wrong format');
    const seeded = tournament.groupStagePlayoffs!.mainBracket!.rounds[0]![0]!;
    expect([seeded.player1Id, seeded.player2Id]).toContain(b);
    // Same winner, narrower margin: B drops to -2 and C rises to 0.
    const corrected = await score(b, c, [3, 2]);
    if (corrected.format !== Format.GROUPS_TO_BRACKET) throw new Error('Wrong format');
    const reseeded = corrected.groupStagePlayoffs!.mainBracket!.rounds[0]![0]!;
    expect([reseeded.player1Id, reseeded.player2Id]).toContain(c);
    expect([reseeded.player1Id, reseeded.player2Id]).not.toContain(b);
  });

  it('rejects stale settings and makes initial playoff generation idempotent', async () => {
    let tournament = await createTournament({ name: 'Delayed playoff requests', format: Format.GROUPS_TO_BRACKET,
      players: names.slice(0, 4), groupCount: 2, qualifiers: [1, 1],
    });
    const untouched = await generatePlayoffs(tournament.id);
    if (untouched.format !== Format.GROUPS_TO_BRACKET) throw new Error('Wrong format');
    expect(untouched.groupStagePlayoffs).toBeUndefined();
    if (tournament.format !== Format.GROUPS_TO_BRACKET) throw new Error('Wrong format');
    for (const group of tournament.groupStage.groups) for (const match of group.schedule.rounds.flatMap((round) => round.matches)) {
      await recordScore(tournament.id, match.id, [[3, 0]], false, group.id);
    }
    tournament = await generatePlayoffs(tournament.id);
    if (tournament.format !== Format.GROUPS_TO_BRACKET) throw new Error('Wrong format');
    const final = tournament.groupStagePlayoffs!.mainBracket!.rounds[0]![0]!;
    const played = await recordScore(tournament.id, final.id, [[3, 0]], false, undefined, 'mainBracket');
    expect(await generatePlayoffs(tournament.id)).toEqual(played);
    await expect(updateGroupStageSettings(tournament.id, { qualifiers: [2, 2], bracketType: BracketType.DOUBLE_ELIM }))
      .rejects.toThrow(PlayoffSettingsLockedError);
    expect((await db.tournaments.findOne(tournament.id).exec())!.toMutableJSON()).toEqual(played);
  });

  it('preserves played playoffs on score-only tiebreak corrections until explicit recalculation', async () => {
    let tournament = await createTournament({ name: 'Frozen playoff draw', format: Format.GROUPS_TO_BRACKET,
      players: names.slice(0, 5), groupCount: 2, qualifiers: [1, 1], groupParticipantIndexes: [[0, 1, 2], [3, 4]],
    });
    if (tournament.format !== Format.GROUPS_TO_BRACKET) throw new Error('Wrong format');
    const a = tournament.players[0]!.id;
    const b = tournament.players[1]!.id;
    const c = tournament.players[2]!.id;
    const d = tournament.players[3]!.id;
    for (const group of tournament.groupStage.groups) for (const match of group.schedule.rounds.flatMap((round) => round.matches)) {
      const pair = new Set([match.player1Id, match.player2Id]);
      let winner = d;
      let loserSets = 0;
      if (pair.has(a)) {
        winner = pair.has(b) ? a : c;
        if (winner === c) loserSets = 2;
      } else if (pair.has(b)) winner = b;
      const scores: [number, number][] = match.player1Id === winner ? [[3, loserSets]] : [[loserSets, 3]];
      await recordScore(tournament.id, match.id, scores, false, group.id);
    }
    tournament = await generatePlayoffs(tournament.id);
    if (tournament.format !== Format.GROUPS_TO_BRACKET) throw new Error('Wrong format');
    const final = tournament.groupStagePlayoffs!.mainBracket!.rounds[0]![0]!;
    const completed = await recordScore(tournament.id, final.id, [[3, 0]], false, undefined, 'mainBracket');
    if (completed.format !== Format.GROUPS_TO_BRACKET) throw new Error('Wrong format');
    const group = completed.groupStage.groups[0]!;
    const match = group.schedule.rounds.flatMap((round) => round.matches).find((match) => [match.player1Id, match.player2Id].includes(a) && [match.player1Id, match.player2Id].includes(b))!;
    const scores: [number, number][] = match.player1Id === a ? [[3, 2]] : [[2, 3]];
    const corrected = await recordScore(completed.id, match.id, scores, false, group.id);
    if (corrected.format !== Format.GROUPS_TO_BRACKET) throw new Error('Wrong format');
    expect(corrected.groupStagePlayoffs).toEqual(completed.groupStagePlayoffs);
    expect(hasPlayoffMismatch(corrected)).toBe(true);
    const change = { type: 'reseed' } as const;
    const preview = planMatchChange(corrected, change).impact;
    expect(preview.deletedResults).toHaveLength(1);
    await expect(saveMatchChange(corrected.id, change)).rejects.toThrow(HistoryConfirmationRequiredError);
    const rebuilt = await saveMatchChange(corrected.id, change, preview.token);
    if (rebuilt.format !== Format.GROUPS_TO_BRACKET) throw new Error('Wrong format');
    expect(hasPlayoffMismatch(rebuilt)).toBe(false);
    expect(rebuilt.groupStagePlayoffs!.mainBracket!.rounds[0]![0]!.winnerId).toBeNull();
  });

  it('removes unplayed playoffs when a group result is cleared', async () => {
    const tournament = await createTournament({
      name: 'Reopen groups', format: Format.GROUPS_TO_BRACKET,
      players: names.slice(0, 4), groupCount: 2, qualifiers: [1, 1],
    });
    if (tournament.format !== Format.GROUPS_TO_BRACKET) throw new Error('Wrong format');
    for (const group of tournament.groupStage.groups) {
      for (const match of group.schedule.rounds.flatMap((r) => r.matches)) {
        await recordScore(tournament.id, match.id, [[3, 0]], false, group.id);
      }
    }
    await generatePlayoffs(tournament.id);
    const group = tournament.groupStage.groups[0]!;
    const cleared = await clearScore(tournament.id, group.schedule.rounds[0]!.matches[0]!.id, group.id);
    if (cleared.format !== Format.GROUPS_TO_BRACKET) throw new Error('Wrong format');
    expect(cleared.groupStagePlayoffs).toBeNull();
    expect(cleared.groupStageBrackets).toBeNull();
    expect(cleared.completedAt).toBeNull();
  });

  it('requires confirmation before discarding later Swiss rounds', async () => {
    let tournament = await createTournament({ name: 'Swiss history', format: Format.SWISS, players: names.slice(0, 4), swissRounds: 3 });
    if (tournament.format !== Format.SWISS) throw new Error('Wrong format');
    const first = tournament.schedule.rounds[0]!.matches[0]!;
    for (let round = 0; round < 3; round++) {
      for (const match of tournament.schedule.rounds[round]!.matches) {
        tournament = await recordScore(tournament.id, match.id, [[3, 0]]);
        if (tournament.format !== Format.SWISS) throw new Error('Wrong format');
      }
      if (round < 2) tournament = await generateNextRound(tournament.id);
      if (tournament.format !== Format.SWISS) throw new Error('Wrong format');
    }
    expect(isSwissTournamentComplete(tournament)).toBe(true);
    const change = { type: 'clear', matchId: first.id } as const;
    const impact = planMatchChange(tournament, change).impact;
    expect(impact.removedRounds).toEqual([2, 3]);
    expect(impact.deletedResults).toHaveLength(4);
    await expect(clearScore(tournament.id, first.id)).rejects.toThrow(HistoryConfirmationRequiredError);
    tournament = await saveMatchChange(tournament.id, change, impact.token);
    if (tournament.format !== Format.SWISS) throw new Error('Wrong format');
    expect(tournament.schedule.rounds).toHaveLength(1);
    expect(isSwissTournamentComplete(tournament)).toBe(false);
    expect(canGenerateNextSwissRound(tournament)).toBe(false);
    expect(tournament.completedAt).toBeNull();
  });

  it('rejects tied scores without changing the tournament', async () => {
    const tournament = await createTournament({
      name: 'Decisive result', format: Format.SINGLE_ELIM, players: names.slice(0, 2),
    });
    if (tournament.format !== Format.SINGLE_ELIM) throw new Error('Wrong format');
    await expect(recordScore(tournament.id, tournament.bracket.rounds[0]![0]!.id, [[0, 0]]))
      .rejects.toThrow('decisive winner');
    expect((await db.tournaments.findOne(tournament.id).exec())!.toMutableJSON()).toEqual(tournament);
  });

  it('respects a points-mode retirement after two lost sets', async () => {
    const tournament = await createTournament({
      name: 'Retirement',
      scoringMode: ScoreMode.POINTS,
      format: Format.SINGLE_ELIM,
      players: names.slice(0, 2),
    });
    if (tournament.format !== Format.SINGLE_ELIM)
      throw new Error('Wrong format');
    const match = tournament.bracket.rounds[0]![0]!;
    const result = await recordScore(tournament.id, match.id, [
      [0, 11],
      [0, 11],
      [111, 0],
    ]);
    expect(result.winnerId).toBe(match.player1Id);
  });

  it('keeps the edited groups and team order on creation', async () => {
    const tournament = await createTournament({
      name: 'Groups',
      format: Format.GROUPS_TO_BRACKET,
      players: names.slice(0, 6),
      teamSize: 2,
      participantPlayerIndexes: [
        [4, 5],
        [0, 1],
        [2, 3],
      ],
      groupCount: 2,
      groupParticipantIndexes: [[0], [1, 2]],
    });
    if (tournament.format !== Format.GROUPS_TO_BRACKET)
      throw new Error('Wrong format');
    expect(tournament.participants![0]!.playerIds).toEqual(
      tournament.players.slice(4).map((p) => p.id),
    );
    expect(tournament.groupStage.groups.map((g) => g.playerIds)).toEqual([
      [tournament.participants![0]!.id],
      tournament.participants!.slice(1).map((p) => p.id),
    ]);
  });

  it('records consolation scores even when old playoff IDs collide', async () => {
    const tournament = await createTournament({
      name: 'Consolation',
      format: Format.GROUPS_TO_BRACKET,
      players: names,
      groupCount: 2,
      qualifiers: [2, 2],
      consolation: true,
    });
    if (tournament.format !== Format.GROUPS_TO_BRACKET)
      throw new Error('Wrong format');
    for (const group of tournament.groupStage.groups)
      for (const match of group.schedule.rounds.flatMap((r) => r.matches)) {
        match.winnerId = match.player1Id;
        match.scores = [[3, 0]];
      }
    tournament.groupStagePlayoffs = buildGroupStagePlayoffs(
      tournament.groupStage,
      tournament.players,
    );
    await db.tournaments.upsert(tournament);
    const match =
      tournament.groupStagePlayoffs.consolationBracket!.rounds[0]![0]!;
    const saved = (await recordScore(
      tournament.id,
      match.id,
      [[3, 0]],
      false,
      undefined,
      'consolationBracket',
    )) as GroupsToBracketTournament;
    expect(
      saved.groupStagePlayoffs!.consolationBracket!.rounds[0]![0]!.winnerId,
    ).toBe(match.player1Id);
    expect(
      saved.groupStagePlayoffs!.mainBracket!.rounds[0]![0]!.winnerId,
    ).toBeNull();
  });

  it('persists group order and removes memberships safely in parallel', async () => {
    const a = await createPlayerGroup('First');
    const b = await createPlayerGroup('Second');
    const player = await createPlayer('Member', 1500, [a.id, b.id]);
    await reorderPlayerGroups([b.id, a.id]);
    const groups = await listPlayerGroups();
    expect(groups.map((g) => g.id)).toEqual([b.id, a.id]);
    await Promise.all([deletePlayerGroup(a.id), deletePlayerGroup(b.id)]);
    const updated = await updatePlayer(player.id, { elo: null });
    expect(updated.groupIds).toEqual([]);
    expect(updated).not.toHaveProperty('elo');
  });

  it('shows a doubles rank on both member profiles', async () => {
    const a = await createPlayer('Doubles A');
    const b = await createPlayer('Doubles B');
    const tournament = await createTournament({
      name: 'Doubles',
      format: Format.SINGLE_ELIM,
      teamSize: 2,
      players: [
        { name: a.name, libraryId: a.id },
        { name: b.name, libraryId: b.id },
        ...names.slice(2, 4),
      ],
    });
    if (tournament.format !== Format.SINGLE_ELIM)
      throw new Error('Wrong format');
    const match = tournament.bracket.rounds[0]![0]!;
    await recordScore(tournament.id, match.id, [[3, 0]]);
    const profileA = await getPlayerProfile(a.id);
    const profileB = await getPlayerProfile(b.id);
    expect(profileA.tournaments[0]!.rankStart).toBe(1);
    expect(profileB.tournaments[0]!.rankStart).toBe(1);
  });

  it('rejects malformed imports before overwriting any entity', async () => {
    expect(parseExportFile('{"version":4}')).toBeNull();
    const tournament = await createTournament({
      name: 'Preserved',
      format: Format.SINGLE_ELIM,
      players: names.slice(0, 2),
    });
    const { bracket: omitted, ...broken } = tournament as Extract<
      typeof tournament,
      { format: Format.SINGLE_ELIM }
    >;
    expect(omitted).toBeDefined();
    const payload = {
      version: 4,
      exportedAt: '',
      tournaments: [broken as typeof tournament],
      players: [],
      groups: [],
    };
    await expect(importPayload(payload)).rejects.toThrow(
      'Invalid import entity',
    );
    expect(
      (await db.tournaments.findOne(tournament.id).exec())!.toJSON().name,
    ).toBe('Preserved');
  });
});

function mockLegacyDatabase(
  stores: Record<string, Record<string, unknown>>,
): void {
  const tx = {
    oncomplete: null as (() => void) | null,
    addEventListener: vi.fn(),
    objectStore: (
      name: string,
    ): {
      getAll: () => { result: unknown[] };
      get: (key: string) => { result: unknown };
    } => ({
      getAll: () => ({ result: Object.values(stores[name] ?? {}) }),
      get: (key) => ({ result: stores[name]?.[key] }),
    }),
  };
  const request = {
    onsuccess: null as (() => void) | null,
    addEventListener: vi.fn(),
    result: {
      objectStoreNames: { contains: (name: string): boolean => name in stores },
      close: vi.fn(),
      transaction: (): typeof tx => {
        queueMicrotask(() => {
          tx.oncomplete?.();
        });
        return tx;
      },
    },
  };
  vi.stubGlobal('indexedDB', {
    open: (): typeof request => {
      queueMicrotask(() => {
        request.onsuccess?.();
      });
      return request;
    },
  });
}

describe('legacy data migration', () => {
  it('normalizes historical Playoff after validating the migration batch', async () => {
    const legacy = { ...await legacyPlayoffTournament(), id: crypto.randomUUID() };
    localStorage.removeItem('tournado-rxdb-migrated-v2');
    mockLegacyDatabase({ tournaments: { [legacy.id]: legacy }, players: {}, groups: {} });
    try {
      await migrateFromOldDatabase(db);
      const stored = (await db.tournaments.findOne(legacy.id).exec())!.toMutableJSON();
      expect(stored).toMatchObject({ groupStagePlayoffs: legacy.groupStageBrackets, groupStageBrackets: null });
      expect(localStorage.getItem('tournado-rxdb-migrated-v2')).toBe('1');
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([2, 3, 4, 5])(
    'recovers legacy version %i without overwriting destination records',
    async (version) => {
      localStorage.removeItem('tournado-rxdb-migrated-v2');
      localStorage.setItem('tournado-rxdb-migrated', '1');
      const player = {
        id: `legacy-${version}`,
        name: 'Original',
        groupIds: [],
        ...(version === 5 ? { version: 1 } : {}),
      };
      const existing = await createPlayer(`Keep newer edits ${version}`);
      const sourcePlayers = [
        player,
        { ...existing, name: 'Stale legacy value' },
      ];
      const library = { players: sourcePlayers, groups: [] };
      let stores: Record<string, Record<string, unknown>>;
      if (version === 2) stores = { tournaments: {}, playerLibrary: { main: library } };
      else if (version === 3) stores = { tournaments: {}, playerLibrary: { players: sourcePlayers, groups: [] } };
      else stores = { tournaments: {}, players: Object.fromEntries(sourcePlayers.map((p) => [p.id, p])), groups: {} };
      mockLegacyDatabase(stores);
      try {
        await Promise.all([
          migrateFromOldDatabase(db),
          migrateFromOldDatabase(db),
        ]);
        const migrated = await db.players.findOne(player.id).exec();
        const preserved = await db.players.findOne(existing.id).exec();
        expect(migrated!.toJSON().version).toBe(1);
        expect(preserved!.toJSON().name).toBe(existing.name);
        expect(localStorage.getItem('tournado-rxdb-migrated-v2')).toBe('1');
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it('migrates valid legacy records and leaves invalid ones unmarked', async () => {
    localStorage.removeItem('tournado-rxdb-migrated-v2');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockLegacyDatabase({
      tournaments: {},
      players: { broken: { id: 'broken' }, valid: { id: 'legacy-valid', name: 'Valid', groupIds: [] } },
      groups: {},
    });
    try {
      await migrateFromOldDatabase(db);
      expect(await db.players.findOne('legacy-valid').exec()).not.toBeNull();
      expect(await db.players.findOne('broken').exec()).toBeNull();
      expect(localStorage.getItem('tournado-rxdb-migrated-v2')).toBeNull();
    } finally {
      warn.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('treats a legacy database without stores as empty', async () => {
    localStorage.removeItem('tournado-rxdb-migrated-v2');
    mockLegacyDatabase({});
    try {
      await migrateFromOldDatabase(db);
      expect(localStorage.getItem('tournado-rxdb-migrated-v2')).toBe('1');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('player library names', () => {
  it('rejects a case-insensitive duplicate when creating a player', async () => {
    await createPlayer('Unique Alice');
    await expect(createPlayer(' unique alice ')).rejects.toThrow('players.errorUnique');
  });
});
