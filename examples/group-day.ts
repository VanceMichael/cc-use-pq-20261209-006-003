import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  backupDual, correspondenceDual, dualLeague,
  league, packet, primaryDual, second, starting,
} from './sample.js';
import { encodeCorrespondence } from '../src/bundle/link.js';

const folder=await mkdtemp(join(tmpdir(),'pitch-day-'));
const paths=Object.fromEntries(['schedule','first','second','partial','broken','archive','report'].map(x=>[x,join(folder,x)]));
function run(args:string[],expected=0) {
  const result=spawnSync(process.execPath,['dist/src/main.js',...args],{encoding:'utf8',timeout:8000});
  if (result.error) {
    throw result.error;
  }
  assert.equal(result.status,expected,result.stdout+'\n'+result.stderr);
  return JSON.parse(result.status===1 ? result.stderr : result.stdout);
}

try {
  await writeFile(paths.schedule,JSON.stringify(league));
  await writeFile(paths.first,packet());
  await writeFile(paths.second,packet(second));
  await writeFile(paths.partial,packet(starting()));
  await writeFile(paths.broken,packet().subarray(0,-1));
  run(['archive',paths.schedule,paths.archive,paths.broken],1);
  run(['archive',paths.schedule,paths.archive,paths.first,paths.second]);
  run(['review',paths.archive,paths.report]);
  const saved=JSON.parse(await readFile(paths.report,'utf8'));
  const approved=run(['check',paths.archive,paths.report]);
  const replay=run(['score-at',paths.archive,'creek-bay','481']);
  assert.deepEqual(replay.score,[2,1]);
  assert.equal(approved.matches,true);
  assert.deepEqual(saved.standings.map((row:{team:string;points:number})=>[row.team,row.points]),
    [['creek',4],['pine',1],['bay',0]]);
  assert.equal(saved.coverage[0].allFinal,false);
  const proof=run(['bench',paths.archive,'creek']);
  assert.equal(proof.fixtures[0].exchanges[0].into,'creek-4');

  // Dual-device reconciliation: the two devices each record three goals, but only four real
  // actions happened. Two pairs have explicit correspondence evidence and merge; the backup's
  // lone goal legitimately covers a primary miss, while the primary's lone goal stays separate.
  const dual=Object.fromEntries(['dual-schedule','primary','backup','claim','link','dual-archive','disputed']
    .map(x=>[x,join(folder,x)]));
  await writeFile(dual['dual-schedule'],JSON.stringify(dualLeague));
  await writeFile(dual.primary,packet(primaryDual));
  await writeFile(dual.backup,packet(backupDual));
  await writeFile(dual.claim,JSON.stringify(correspondenceDual));
  run(['attest',dual.claim,dual.link]);
  assert.deepEqual(Buffer.from(await readFile(dual.link)),encodeCorrespondence(correspondenceDual));
  run(['archive',dual['dual-schedule'],dual['dual-archive'],dual.primary,dual.backup,dual.link]);
  const confirmed=run(['reconcile',dual['dual-archive'],'creek-bay']);
  assert.equal(confirmed.status,'reconciled');
  assert.equal(confirmed.pointsConfirmed,true);
  assert.deepEqual(confirmed.score,[4,0]);
  // Without the correspondence record the same logs stay pending and earn nothing.
  run(['archive',dual['dual-schedule'],dual.disputed,dual.primary,dual.backup]);
  const pending=run(['reconcile',dual.disputed,'creek-bay']);
  assert.equal(pending.status,'review');
  assert.equal(pending.pointsConfirmed,false);
  const board=run(['group',dual.disputed,'a']);
  assert.equal(board.rows.find((row:{team:string})=>row.team==='creek').points,0);
  assert.deepEqual(board.coverage.review,['creek-bay']);

  console.log(JSON.stringify({ validation:approved.matches,score:replay.score,leader:saved.standings[0].team,
    stillScheduled:saved.coverage[0].pending,
    reconciledScore:confirmed.score,disputedPoints:board.rows.find((row:{team:string})=>row.team==='creek').points }));
} finally {
  await rm(folder,{recursive:true,force:true});
}

