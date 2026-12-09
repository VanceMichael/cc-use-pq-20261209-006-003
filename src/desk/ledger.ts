import { decodeMatch, type DecodedMatch } from '../bundle/match.js';
import { decodeCorrespondence, isCorrespondence, type DecodedCorrespondence } from '../bundle/link.js';
import { digest, MatchError } from '../bundle/wire.js';
import { admission, deviceRole, parseLeague } from '../competition/register.js';
import { play, type MatchView } from '../competition/play.js';
import { groupCoverage, standings } from '../competition/standings.js';
import { reconcile } from './reconcile.js';

interface FixtureFiles {
  logs: Map<string, DecodedMatch>;
  link: DecodedCorrespondence | null;
  linkDuplicates: number;
  copyDuplicates: number;
}

export function audit(catalogue: unknown, packets: Buffer[]) {
  const league = parseLeague(catalogue);
  if (packets.length > league.fixtures.length * 3 + 128) {
    throw new MatchError('capacity','too many evidence files for schedule');
  }
  const grouped = new Map<string, FixtureFiles>();
  const identifiers = new Map<string,string>();
  let duplicates = 0;
  let admittedEvents = 0;

  const bucket = (fixtureId: string): FixtureFiles => {
    let entry = grouped.get(fixtureId);
    if (!entry) {
      entry = { logs:new Map(),link:null,linkDuplicates:0,copyDuplicates:0 };
      grouped.set(fixtureId,entry);
    }
    return entry;
  };

  for (const bytes of packets) {
    if (isCorrespondence(bytes)) {
      const link = decodeCorrespondence(bytes);
      const fixture = league.fixtures.find(f => f.id === link.match);
      if (!fixture) {
        throw new MatchError('rules',`correspondence references unscheduled fixture ${link.match}`);
      }
      if (fixture.recorder !== link.primary || fixture.backup !== link.backup) {
        throw new MatchError('rules',`correspondence devices do not match the registration for ${fixture.id}`);
      }
      const entry = bucket(fixture.id);
      if (entry.link) {
        if (entry.link.fingerprint !== link.fingerprint) {
          throw new MatchError('conflict',`fixture ${fixture.id} has two distinct correspondence records`);
        }
        entry.linkDuplicates += 1;
        duplicates += 1;
        continue;
      }
      entry.link = link;
      continue;
    }

    const decoded = decodeMatch(bytes);
    const fixture = admission(league,decoded);
    const identifier = decoded.recorder + ':' + decoded.serial;
    const seen = identifiers.get(identifier);
    if (seen) {
      if (seen !== decoded.fingerprint) {
        throw new MatchError('conflict',`device serial ${identifier} refers to different data`);
      }
      duplicates += 1;
      bucket(fixture.id).copyDuplicates += 1;
      continue;
    }
    identifiers.set(identifier,decoded.fingerprint);

    const entry = bucket(fixture.id);
    if (entry.logs.has(decoded.recorder) || entry.logs.size >= 2) {
      throw new MatchError('conflict',`fixture ${fixture.id} has multiple distinct match logs`);
    }
    admittedEvents += decoded.actions.length;
    if (admittedEvents > 30_000) {
      throw new MatchError('capacity','league review exceeds the supported event count');
    }
    entry.logs.set(decoded.recorder,decoded);
  }

  const reports = new Map<string,MatchView>();
  for (const [fixtureId,entry] of grouped) {
    const fixture = league.fixtures.find(f => f.id === fixtureId)!;
    const logs = [...entry.logs.values()];
    if (logs.length === 1) {
      // Original single-device path stays exactly as before.
      reports.set(fixtureId,play(league,fixture,logs[0]));
      continue;
    }
    const primary = entry.logs.get(fixture.recorder);
    const backup = entry.logs.get(fixture.backup ?? '');
    if (!primary || !backup) {
      throw new MatchError('conflict',
        `fixture ${fixtureId} needs one primary and one registered backup device log`);
    }
    deviceRole(fixture,primary.recorder);
    reports.set(fixtureId,reconcile(league,fixture,primary,backup,entry.link));
  }

  const matches = [...reports.values()].sort((a,b)=>a.fixture.localeCompare(b.fixture));
  const fingerprint = digest(JSON.stringify([league,matches.map(m=>m.fingerprint)])).toString('hex');
  return { title:league.title,fingerprint,duplicates,matches,
    standings:standings(league,reports),coverage:groupCoverage(league,reports) };
}

export type LedgerReport = ReturnType<typeof audit>;

export function matchTimeline(report: LedgerReport, id: string, after: number, upto: number) {
  const match = report.matches.find(m=>m.fixture===id);
  if (!match) {
    throw new MatchError('not-found',`match ${id} has no admitted bundle`);
  }
  const events = match.events.filter(e=>after <= e.action.sequence && e.action.sequence <= upto);
  const entryScore = match.events.findLast(e=>e.action.sequence < after)?.score ?? [0,0];
  const exitScore = events.at(-1)?.score ?? entryScore;
  return { fixture:match.fixture,source:match.fingerprint,phase:match.phase,after,upto,entryScore,exitScore,events };
}

export function compareGroups(before: LedgerReport, after: LedgerReport) {
  const teams = (report: LedgerReport) => report.standings.map(r=>r.group+'/'+r.team).sort().join('|');
  if (before.title!==after.title || teams(before)!==teams(after)) {
    throw new MatchError('conflict','reports refer to different competition teams');
  }
  const old = new Map(before.standings.map(row=>[row.team,row]));
  const changes = after.standings.flatMap(row=>{
    const previous = old.get(row.team)!;
    if (previous.rank === row.rank && previous.points === row.points && previous.played === row.played &&
        previous.for === row.for && previous.against === row.against &&
        previous.sources.join('|') === row.sources.join('|')) {
      return [];
    }
    return [{ team:row.team,group:row.group,oldRank:previous.rank,newRank:row.rank,
      pointsDelta:row.points-previous.points,playedDelta:row.played-previous.played,
      scoreDelta:[row.for-previous.for,row.against-previous.against],
      addedSources:row.sources.filter(s=>!previous.sources.includes(s)),
      removedSources:previous.sources.filter(s=>!row.sources.includes(s)) }];
  });
  const prior = new Map(before.matches.map(m=>[m.fixture,m.fingerprint]));
  const current = new Map(after.matches.map(m=>[m.fixture,m.fingerprint]));
  const sources = [...new Set([...prior.keys(),...current.keys()])].sort().flatMap(fixture=>{
    const previous = prior.get(fixture);
    const next = current.get(fixture);
    return previous===next ? [] : [{fixture,before:previous ?? null,after:next ?? null}];
  });
  return { old:before.fingerprint,new:after.fingerprint,changes,sources };
}
