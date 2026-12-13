import { getTournamentPlayoffs } from './tournamentCompatibility';
import { Format, BracketType } from '../types';
import { ensureParticipants } from './participantUtils';
import { generateDoubleElim, getDoubleElimWinner } from './doubleElimUtils';
import type { Bracket, DoubleElim, Tournament, Group, GroupStage } from '../types';
import type { Match } from '../types/core';
import { generateBracket, nextPowerOf2 } from './bracketUtils';

/** Entrant counts follow the same clamping and lucky-loser rules as getGroupAdvancers. */
function estimatePlayoffMatchCount(groupStage: GroupStage): number {
  const { settings, groups } = groupStage;
  const sizes = groups.map((group) => group.playerIds.length);
  const qualifierCount = sizes.reduce((sum, size, i) => sum + Math.min(Math.max(0, Number(settings.qualifiers[i]) || 0), size), 0);
  const nonQualifierCount = sizes.reduce((sum, size) => sum + size, 0) - qualifierCount;
  const luckyCount = Math.min(nextPowerOf2(qualifierCount || 1) - qualifierCount, nonQualifierCount);
  const doubleElim = settings.bracketType === BracketType.DOUBLE_ELIM;
  // Counts the matches of a placeholder draw, exactly as a generated draw is counted below.
  const countFor = (entrants: number): number => {
    if (entrants < 2) return 0;
    const players = Array.from({ length: entrants }, (_, i) => ({ id: `estimate-${i}`, name: '' }));
    return doubleElim ? doubleElimMatches(generateDoubleElim(players)).length : bracketMatches(generateBracket(players)).length;
  };
  const consolationCount = settings.consolation ? nonQualifierCount - luckyCount : 0;
  return countFor(qualifierCount + luckyCount) + countFor(consolationCount);
}

function bracketMatches(bracket: Bracket): Match[] {
  const matches = bracket.rounds.flat();
  if (bracket.thirdPlaceMatch) matches.push(bracket.thirdPlaceMatch);
  return matches.filter((match) => !match.dummy);
}

function doubleElimMatches(bracket: DoubleElim): Match[] {
  const { winners, losers, finals } = bracket;
  const matches = [...winners.rounds.flat(), ...losers.rounds.flat(), finals.grandFinal];
  if (!getDoubleElimWinner(bracket) || finals.resetFinal.player1Id) matches.push(finals.resetFinal);
  return matches.filter((match) => !match.dummy && (match.player1Id !== null || match.player2Id !== null || !getDoubleElimWinner(bracket)));
}

export function computeTournamentProgress(tournament: Tournament): { completed: number; total: number } {
  switch (tournament.format) {
    case Format.SINGLE_ELIM: {
      const allMatches: Match[] = tournament.bracket.rounds.flat().filter(m => !m.dummy);
      if (tournament.bracket.thirdPlaceMatch === null || tournament.bracket.thirdPlaceMatch === undefined) {
        // no third place match
      } else {
        allMatches.push(tournament.bracket.thirdPlaceMatch);
      }
      return {
        total: allMatches.length,
        completed: allMatches.filter(m => m.winnerId !== null).length,
      };
    }
    case Format.DOUBLE_ELIM: {
      const allMatches = doubleElimMatches(tournament.doubleElim);
      return {
        total: allMatches.length,
        completed: allMatches.filter(m => m.winnerId !== null).length,
      };
    }
    case Format.ROUND_ROBIN: {
      const allMatches = tournament.schedule.rounds.flatMap(r => r.matches).filter(m => !m.dummy);
      return {
        total: allMatches.length,
        completed: allMatches.filter(m => m.winnerId !== null).length,
      };
    }
    case Format.SWISS: {
      const total = tournament.totalRounds * Math.floor(ensureParticipants(tournament.players, tournament.participants).length / 2);
      const completed = tournament.schedule.rounds
        .flatMap(r => r.matches)
        .filter(m => !m.dummy && m.winnerId !== null).length;
      return { total, completed };
    }
    case Format.GROUPS_TO_BRACKET: {
      const groupMatches = tournament.groupStage.groups
        .flatMap(g => g.schedule.rounds.flatMap(r => r.matches))
        .filter(m => !m.dummy);

      const playoffs = getTournamentPlayoffs(tournament);
      const playoffMatches: Match[] = [];

      if (playoffs != null) {
        if (playoffs.mainBracket != null) playoffMatches.push(...bracketMatches(playoffs.mainBracket));
        if (playoffs.mainDoubleElim != null) playoffMatches.push(...doubleElimMatches(playoffs.mainDoubleElim));
        if (playoffs.consolationBracket != null) playoffMatches.push(...bracketMatches(playoffs.consolationBracket));
        if (playoffs.consolationDoubleElim != null) playoffMatches.push(...doubleElimMatches(playoffs.consolationDoubleElim));

        const allMatches = [...groupMatches, ...playoffMatches];
        return {
          total: allMatches.length,
          completed: allMatches.filter(m => m.winnerId !== null).length,
        };
      }

      // Playoffs not yet generated — estimate expected total so bar doesn't jump
      const estimatedPlayoff = estimatePlayoffMatchCount(tournament.groupStage);
      return {
        total: groupMatches.length + estimatedPlayoff,
        completed: groupMatches.filter(m => m.winnerId !== null).length,
      };
    }
  }
}

export function computeGroupProgress(group: Group): { completed: number; total: number } {
  const matches = group.schedule.rounds.flatMap(r => r.matches).filter(m => !m.dummy);
  return {
    completed: matches.filter(m => m.winnerId !== null).length,
    total: matches.length,
  };
}
