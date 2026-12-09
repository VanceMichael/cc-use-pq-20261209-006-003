import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  backupDual, correspondenceDual, dualLeague, league, packet, primaryDual,
} from '../examples/sample.js';
import type { MatchBundle } from '../src/bundle/match.js';
import {
  decodeCorrespondence, encodeCorrespondence, MAX_CORRESPONDENCE,
} from '../src/bundle/link.js';
import { MatchError } from '../src/bundle/wire.js';
import { audit } from '../src/desk/ledger.js';
import { reconcile, CORRESPONDENCE_WINDOW_SECONDS } from '../src/desk/reconcile.js';
import { groupEvidence, reconciliationReview } from '../src/desk/provenance.js';
import { qualification } from '../src/desk/qualification.js';

const primary = packet(primaryDual);
const backup = packet(backupDual);
const link = encodeCorrespondence(correspondenceDual);
const fixtureId = 'creek-bay';

function finish(bundle: MatchBundle, mutate: (copy: MatchBundle) => void): Buffer {
  const copy = structuredClone(bundle);
  mutate(copy);
  return packet(copy);
}

test('correspondence wire format round-trips and rejects damaged framing', () => {
  const decoded = decodeCorrespondence(link);
  assert.equal(decoded.match, fixtureId);
  assert.equal(decoded.primary, 'field-one');
  assert.equal(decoded.backup, 'field-one-spare');
  assert.deepEqual(decoded.pairs, correspondenceDual.pairs);
  assert.deepEqual(encodeCorrespondence(decoded), link);
  const damaged = Buffer.from(link);
  damaged[20] ^= 7;
  assert.throws(() => decodeCorrespondence(damaged), e => e instanceof MatchError);
  assert.throws(() => decodeCorrespondence(link.subarray(0, -1)), e => e instanceof MatchError);
  assert.throws(() => decodeCorrespondence(Buffer.alloc(MAX_CORRESPONDENCE + 1)),
    e => e instanceof MatchError && e.reason === 'capacity');
  assert.throws(() => encodeCorrespondence({ ...correspondenceDual, primary: correspondenceDual.backup }),
    /distinct devices/);
  assert.throws(() => encodeCorrespondence({ ...correspondenceDual,
    pairs:[...correspondenceDual.pairs, { primarySequence: 2, backupSequence: 2 }] }),
    /duplicate correspondence pair/);
});

test('only evidence-linked goals collapse; a backup-only goal still counts with provenance', () => {
  const report = audit(dualLeague, [primary, backup, link]);
  const match = report.matches.find(m => m.fixture === fixtureId)!;
  assert.equal(match.reconciliation.status, 'reconciled');
  // Primary and backup each logged 3 goals; two pairs merge, the lone backup goal survives.
  assert.deepEqual(match.score, [4, 0]);
  const goals = match.events.filter(e => e.action.kind === 'goal');
  assert.equal(goals.length, 4);
  const paired = goals.find(g => g.action.second === 34)!;
  assert.deepEqual(paired.provenance?.map(s => s.device), ['field-one', 'field-one-spare']);
  assert.deepEqual(paired.provenance?.map(s => s.sequence), [2, 2]);
  const covered = goals.find(g => g.action.second === 500)!;
  assert.deepEqual(covered.provenance, [{ device: 'field-one-spare', serial: 7, sequence: 8 }]);
  const primaryOnly = goals.find(g => g.action.second === 411)!;
  assert.deepEqual(primaryOnly.provenance, [{ device: 'field-one', serial: 1, sequence: 8 }]);
  assert.deepEqual(match.reconciliation.backupOnlyGoals,
    [{ device: 'field-one-spare', serial: 7, sequence: 8 }]);
  assert.deepEqual(match.reconciliation.primaryOnlyGoals,
    [{ device: 'field-one', serial: 1, sequence: 8 }]);
  assert.equal(match.reconciliation.correspondence?.record, decodeCorrespondence(link).fingerprint);
});

test('the genuine completed score feeds points; no extra and no missing goal', () => {
  const report = audit(dualLeague, [primary, backup, link]);
  const row = report.standings.find(r => r.team === 'creek')!;
  assert.equal(row.played, 1);
  assert.equal(row.points, 3);
  assert.equal(row.for, 4);
  assert.deepEqual(row.sources, [fixtureId]);
  assert.equal(report.coverage[0].final.includes(fixtureId), true);
  assert.deepEqual(report.coverage[0].review, []);
  assert.equal(qualification(report, 'a', 1).complete, false);
  const review = reconciliationReview(report, fixtureId);
  assert.equal(review.pointsConfirmed, true);
  assert.equal(review.status, 'reconciled');
  assert.deepEqual(review.goals.map(g => g.second), [34, 402, 411, 500]);
});

test('two device logs without correspondence evidence stay pending and earn no points', () => {
  const report = audit(dualLeague, [primary, backup]);
  const match = report.matches.find(m => m.fixture === fixtureId)!;
  assert.equal(match.reconciliation.status, 'review');
  assert.ok(match.reconciliation.pending[0].includes('without correspondence evidence'));
  // Primary technical record remains visible for the desk to inspect.
  assert.deepEqual(match.score, [3, 0]);
  assert.equal(report.standings.find(r => r.team === 'creek')!.played, 0);
  assert.deepEqual(report.coverage[0].review, [fixtureId]);
  assert.equal(report.coverage[0].allFinal, false);
  assert.equal(reconciliationReview(report, fixtureId).pointsConfirmed, false);
  assert.deepEqual(new Set(qualification(report, 'a', 1).pending),
    new Set(['bay-pine', fixtureId, 'pine-creek']));
  const group = groupEvidence(report, 'a');
  assert.equal(group.matches.find(m => m.fixture === fixtureId)!.reconciliation.status, 'review');
});

test('a fast second goal is never merged by clock proximity alone', () => {
  // Claim the quick 411 primary goal is the same action as the 500 backup goal. They are more
  // than the window apart and describe different actors, so it must be refused, not merged.
  const badLink = encodeCorrespondence({
    ...correspondenceDual,
    pairs: [
      ...correspondenceDual.pairs,
      { primarySequence: 8, backupSequence: 8 },
    ],
  });
  const report = audit(dualLeague, [primary, backup, badLink]);
  const match = report.matches.find(m => m.fixture === fixtureId)!;
  assert.equal(match.reconciliation.status, 'review');
  assert.ok(match.reconciliation.pending.some(p => p.includes('8/8')));
  assert.equal(report.standings.find(r => r.team === 'creek')!.points, 0);
});

test('pairs outside the time window or with differing facts are rejected into review', () => {
  const drifted = finish(backupDual, copy => {
    const goal = copy.actions[1];
    if (goal.kind === 'goal') { goal.second = 60; }
  });
  const report = audit(dualLeague, [primary, drifted, link]);
  const match = report.matches.find(m => m.fixture === fixtureId)!;
  assert.equal(match.reconciliation.status, 'review');
  assert.ok(match.reconciliation.pending.some(p =>
    p.includes(String(CORRESPONDENCE_WINDOW_SECONDS))));
  const wrongActor = finish(backupDual, copy => {
    const goal = copy.actions[1];
    if (goal.kind === 'goal') { goal.actor = 3; }
  });
  const report2 = audit(dualLeague, [primary, wrongActor, link]);
  assert.equal(report2.matches[0].reconciliation.status, 'review');
  assert.ok(report2.matches[0].reconciliation.pending.some(p => p.includes('different goal facts')));
});

test('references to missing or non-goal sequences cannot create a confirmed result', () => {
  const missing = encodeCorrespondence({ ...correspondenceDual,
    pairs: [{ primarySequence: 2, backupSequence: 99 }] });
  const report = audit(dualLeague, [primary, backup, missing]);
  assert.equal(report.matches[0].reconciliation.status, 'review');
  assert.ok(report.matches[0].reconciliation.pending[0].includes('missing local sequence'));
  const nonGoal = encodeCorrespondence({ ...correspondenceDual,
    pairs: [{ primarySequence: 3, backupSequence: 3 }] });
  const report2 = audit(dualLeague, [primary, backup, nonGoal]);
  assert.ok(report2.matches[0].reconciliation.pending.some(p => p.includes('two goals')));
});

test('duplicate copies stay idempotent; distinct serials and foreign packets are blocked', () => {
  const report = audit(dualLeague, [primary, primary, backup, backup, link, link]);
  assert.equal(report.duplicates, 3);
  assert.equal(report.matches.find(m => m.fixture === fixtureId)!.reconciliation.status, 'reconciled');
  // A packet whose device is not registered for its declared fixture is rejected at admission.
  assert.throws(() => audit(dualLeague, [packet({ ...primaryDual, recorder: 'field-two' })]),
    /cannot deliver/);
  // Two distinct logs from the very same device remain a hard conflict.
  assert.throws(() => audit(dualLeague, [primary, finish(primaryDual, c => { c.serial = 9; })]),
    /multiple distinct match logs/);
  // A backup packet is not admitted when the fixture registered no backup device.
  assert.throws(() => audit(league, [backup]), /cannot deliver/);
});

test('a correspondence record naming the wrong devices or fixture is refused', () => {
  const wrongDevices = encodeCorrespondence({ ...correspondenceDual, backup: 'field-two' });
  assert.throws(() => audit(dualLeague, [primary, backup, wrongDevices]), /do not match the registration/);
  const wrongFixture = encodeCorrespondence({ ...correspondenceDual, match: 'bay-pine' });
  assert.throws(() => audit(dualLeague, [primary, backup, wrongFixture]), /unscheduled|do not match/);
});

test('damaged correspondence bytes fail closed without touching confirmed single-device results', () => {
  const broken = Buffer.from(link);
  broken[broken.length - 1] ^= 15;
  assert.throws(() => audit(dualLeague, [primary, backup, broken]), e => e instanceof MatchError);
  // The untouched single-device match in another fixture still confirms normally.
  const solo = audit(league, [packet()]);
  assert.equal(solo.matches[0].reconciliation.status, 'single-device');
  assert.deepEqual(solo.matches[0].score, [2, 1]);
  assert.equal(solo.standings.find(r => r.team === 'creek')!.points, 3);
});

test('reconciliation is deterministic regardless of input ordering', () => {
  const a = audit(dualLeague, [link, backup, primary]);
  const b = audit(dualLeague, [primary, link, backup]);
  assert.equal(a.fingerprint, b.fingerprint);
  assert.deepEqual(a.matches[0], b.matches[0]);
});
