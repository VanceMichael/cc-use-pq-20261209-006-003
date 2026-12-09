import type { Action } from '../bundle/match.js';
import type { DecodedMatch } from '../bundle/match.js';
import type { DecodedCorrespondence } from '../bundle/link.js';
import { digest, MatchError } from '../bundle/wire.js';
import { deviceRole, type Fixture, type League } from '../competition/register.js';
import { play, type EventView, type MatchView, type Reconciliation, type SourceRef } from '../competition/play.js';

/** Two local records are treated as the same physical action only within this clock spread. */
export const CORRESPONDENCE_WINDOW_SECONDS = 10;

interface GoalFact {
  side: 'home' | 'away';
  actor: number;
  own: boolean;
}

function isGoal(action: Action): action is Extract<Action,{ kind:'goal' }> {
  return action.kind === 'goal';
}

function goalFact(action: Action): GoalFact {
  if (!isGoal(action)) {
    throw new MatchError('rules','correspondence can only link goal actions');
  }
  return { side:action.side,actor:action.actor,own:action.own };
}

function source(packet: DecodedMatch, sequence: number): SourceRef {
  return { device:packet.recorder,serial:packet.serial,sequence };
}

function deviceEvidence(role: 'primary' | 'backup', packet: DecodedMatch) {
  return { role,device:packet.recorder,serial:packet.serial,fingerprint:packet.fingerprint,
    goals:packet.actions.filter(isGoal).length };
}

/**
 * Merge two independently recorded device logs using explicit, checksummed correspondence
 * evidence. Only goals named in a verified pair collapse into one physical action; every other
 * record (including goals seen by just one device) stays on the record with its provenance.
 * Anything that cannot be proven from the evidence puts the fixture into review instead of
 * changing the score.
 */
export function reconcile(
  league: League,
  fixture: Fixture,
  primaryPacket: DecodedMatch,
  backupPacket: DecodedMatch,
  link: DecodedCorrespondence | null,
): MatchView {
  deviceRole(fixture,primaryPacket.recorder);
  deviceRole(fixture,backupPacket.recorder);
  if (primaryPacket.recorder !== fixture.recorder || backupPacket.recorder !== fixture.backup) {
    throw new MatchError('rules',`devices do not match the registered roles for ${fixture.id}`);
  }
  if (primaryPacket.recorder === backupPacket.recorder) {
    throw new MatchError('rules','primary and backup must be distinct devices');
  }

  // Both device logs must independently satisfy the match rules before any merge.
  const primaryView = play(league,fixture,primaryPacket);
  play(league,fixture,backupPacket);

  const pending: string[] = [];
  if (!link) {
    pending.push('two device logs arrived without correspondence evidence');
    return reviewView(fixture,primaryView,primaryPacket,backupPacket,null,[],pending);
  }
  if (link.match !== fixture.id || link.primary !== fixture.recorder || link.backup !== fixture.backup) {
    pending.push('correspondence record does not name this fixture and its registered devices');
    return reviewView(fixture,primaryView,primaryPacket,backupPacket,link,[],pending);
  }

  const primaryBySeq = new Map(primaryPacket.actions.map(action => [action.sequence,action]));
  const backupBySeq = new Map(backupPacket.actions.map(action => [action.sequence,action]));
  const seenPrimary = new Set<number>();
  const seenBackup = new Set<number>();
  const pairs: { primary: SourceRef; backup: SourceRef }[] = [];

  for (const pair of link.pairs) {
    const primaryAction = primaryBySeq.get(pair.primarySequence);
    const backupAction = backupBySeq.get(pair.backupSequence);
    if (!primaryAction || !backupAction) {
      pending.push(`pair ${pair.primarySequence}/${pair.backupSequence} references a missing local sequence`);
      continue;
    }
    if (seenPrimary.has(pair.primarySequence) || seenBackup.has(pair.backupSequence)) {
      pending.push(`pair ${pair.primarySequence}/${pair.backupSequence} reuses a local sequence`);
      continue;
    }
    if (!isGoal(primaryAction) || !isGoal(backupAction)) {
      pending.push(`pair ${pair.primarySequence}/${pair.backupSequence} does not link two goals`);
      continue;
    }
    const a = goalFact(primaryAction);
    const b = goalFact(backupAction);
    if (a.side !== b.side || a.actor !== b.actor || a.own !== b.own) {
      pending.push(`pair ${pair.primarySequence}/${pair.backupSequence} describes different goal facts`);
      continue;
    }
    if (Math.abs(primaryAction.second - backupAction.second) > CORRESPONDENCE_WINDOW_SECONDS) {
      pending.push(`pair ${pair.primarySequence}/${pair.backupSequence} is outside the ${CORRESPONDENCE_WINDOW_SECONDS}-second window`);
      continue;
    }
    seenPrimary.add(pair.primarySequence);
    seenBackup.add(pair.backupSequence);
    pairs.push({ primary:source(primaryPacket,pair.primarySequence),
      backup:source(backupPacket,pair.backupSequence) });
  }

  const primaryOnlyGoals = primaryPacket.actions
    .filter(action => isGoal(action) && !seenPrimary.has(action.sequence))
    .map(action => source(primaryPacket,action.sequence));
  const backupOnlyGoals = backupPacket.actions
    .filter(action => isGoal(action) && !seenBackup.has(action.sequence))
    .map(action => source(backupPacket,action.sequence));

  const correspondence = {
    record:link.fingerprint,
    pairs:[...pairs].sort((x,y) =>
      x.primary.sequence - y.primary.sequence || x.backup.sequence - y.backup.sequence),
  };

  if (pending.length) {
    return reviewView(fixture,primaryView,primaryPacket,backupPacket,link,
      correspondence.pairs,pending,primaryOnlyGoals,backupOnlyGoals);
  }

  // Verified merge: primary timeline, with provenance attached, plus backup-only goals
  // (legitimate coverage of goals the primary device missed).
  const pairedBackup = new Map([...seenBackup].map(sequence => {
    const action = backupBySeq.get(sequence)!;
    return [action.sequence,action];
  }));
  const merged: { action: Action; provenance: SourceRef[] }[] = [];
  for (const action of primaryPacket.actions) {
    if (isGoal(action) && seenPrimary.has(action.sequence)) {
      const linked = link.pairs.find(p => p.primarySequence === action.sequence)!;
      merged.push({ action,provenance:[source(primaryPacket,action.sequence),
        source(backupPacket,linked.backupSequence)] });
    } else {
      merged.push({ action,provenance:[source(primaryPacket,action.sequence)] });
    }
  }
  for (const action of backupPacket.actions) {
    if (isGoal(action) && !seenBackup.has(action.sequence)) {
      insertByClock(merged,{ action,provenance:[source(backupPacket,action.sequence)] });
    }
  }
  merged.sort((x,y) => x.action.second - y.action.second ||
    Number(y.provenance.some(s => s.device === backupPacket.recorder)) -
    Number(x.provenance.some(s => s.device === backupPacket.recorder)));

  const mergedPacket: DecodedMatch = {
    match:fixture.id,
    recorder:primaryPacket.recorder,
    serial:primaryPacket.serial,
    actions:merged.map((entry,index) => ({ ...entry.action,sequence:index + 1 })),
    fingerprint:primaryPacket.fingerprint,
  };

  let view: MatchView;
  try {
    view = play(league,fixture,mergedPacket);
  } catch (error) {
    if (error instanceof MatchError) {
      return reviewView(fixture,primaryView,primaryPacket,backupPacket,link,
        correspondence.pairs,[`merged timeline is not playable: ${error.message}`],
        primaryOnlyGoals,backupOnlyGoals);
    }
    throw error;
  }

  // Re-attach provenance by merged order (play() renumbered but kept order).
  view.events.forEach((event: EventView,index) => {
    event.provenance = merged[index]?.provenance;
  });
  view.fingerprint = mergedFingerprint(view);
  view.reconciliation = {
    status:'reconciled',
    devices:[deviceEvidence('primary',primaryPacket),deviceEvidence('backup',backupPacket)],
    correspondence,
    primaryOnlyGoals:[...primaryOnlyGoals].sort((a,b) => a.sequence - b.sequence),
    backupOnlyGoals:[...backupOnlyGoals].sort((a,b) => a.sequence - b.sequence),
    pending:[],
  };
  return view;
}

function insertByClock(
  merged: { action: Action; provenance: SourceRef[] }[],
  entry: { action: Action; provenance: SourceRef[] },
): void {
  let index = merged.findIndex(existing => existing.action.second > entry.action.second);
  if (index === -1) {
    index = merged.length;
  }
  merged.splice(index,0,entry);
}

function mergedFingerprint(view: MatchView): string {
  const stable = {
    fixture:view.fixture,
    score:view.score,
    events:view.events.map(event => ({
      kind:event.action.kind,second:event.action.second,provenance:event.provenance })),
  };
  return digest(JSON.stringify(stable)).toString('hex');
}

function reviewView(
  fixture: Fixture,
  primaryView: MatchView,
  primaryPacket: DecodedMatch,
  backupPacket: DecodedMatch,
  link: DecodedCorrespondence | null,
  pairs: { primary: SourceRef; backup: SourceRef }[],
  pending: string[],
  primaryOnlyGoals: SourceRef[] = [],
  backupOnlyGoals: SourceRef[] = [],
): MatchView {
  // Preserve the primary device's technical record while marking the score as unverified.
  const view: MatchView = structuredClone(primaryView);
  view.fingerprint = digest(JSON.stringify({
    fixture:fixture.id,review:true,
    primary:primaryPacket.fingerprint,backup:backupPacket.fingerprint,
    link:link?.fingerprint ?? null,pending,
  })).toString('hex');
  const reconciliation: Reconciliation = {
    status:'review',
    devices:[deviceEvidence('primary',primaryPacket),deviceEvidence('backup',backupPacket)],
    correspondence:link ? { record:link.fingerprint,pairs } : null,
    primaryOnlyGoals:[...primaryOnlyGoals].sort((a,b) => a.sequence - b.sequence),
    backupOnlyGoals:[...backupOnlyGoals].sort((a,b) => a.sequence - b.sequence),
    pending,
  };
  view.reconciliation = reconciliation;
  return view;
}

export function needsReview(view: MatchView): boolean {
  return view.reconciliation.status === 'review';
}
