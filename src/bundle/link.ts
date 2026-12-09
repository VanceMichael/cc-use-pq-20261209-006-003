import { timingSafeEqual } from 'node:crypto';
import { digest, int, key, MatchError, Reader, Writer } from './wire.js';
import { MAX_BUNDLE, MAX_EVENTS } from './match.js';
import { list, object } from '../competition/register.js';

export const MAX_CORRESPONDENCE = 16 * 1024;
const maxPairs = 512;

export interface CorrespondencePair {
  primarySequence: number;
  backupSequence: number;
}

export interface Correspondence {
  match: string;
  primary: string;
  backup: string;
  pairs: CorrespondencePair[];
}

export type DecodedCorrespondence = Correspondence & { fingerprint: string };

export function encodeCorrespondence(record: Correspondence): Buffer {
  const payload = new Writer();
  payload.reference(record.match,'fixture');
  payload.reference(record.primary,'primary device');
  payload.reference(record.backup,'backup device');
  if (record.primary === record.backup) {
    throw new MatchError('invalid','correspondence needs two distinct devices');
  }
  const pairs = record.pairs;
  int(pairs.length,'correspondence pair count',0,maxPairs);
  payload.u16(pairs.length);
  const used = new Set<string>();
  for (const pair of pairs) {
    const primary = int(pair.primarySequence,'primary sequence',1,MAX_EVENTS);
    const backup = int(pair.backupSequence,'backup sequence',1,MAX_EVENTS);
    const token = primary + ':' + backup;
    if (used.has(token)) {
      throw new MatchError('invalid','duplicate correspondence pair');
    }
    used.add(token);
    payload.u16(primary);
    payload.u16(backup);
  }
  const body = payload.build();
  const envelope = new Writer();
  envelope.push(Buffer.from('PSCR'));
  envelope.u8(1);
  envelope.u8(0);
  envelope.u32(body.length);
  envelope.push(body);
  const content = envelope.build();
  return Buffer.concat([content,digest(content)]);
}

export function decodeCorrespondence(bytes: Buffer): DecodedCorrespondence {
  if (bytes.length > MAX_CORRESPONDENCE) {
    throw new MatchError('capacity','correspondence record exceeds maximum byte count');
  }
  const envelope = new Reader(bytes);
  if (envelope.take(4).toString('ascii') !== 'PSCR') {
    throw new MatchError('invalid','unknown correspondence magic',0);
  }
  if (envelope.u8() !== 1 || envelope.u8() !== 0) {
    throw new MatchError('invalid','unsupported correspondence version or flags',4);
  }
  const length = envelope.u32();
  if (length + 32 !== envelope.left) {
    throw new MatchError('invalid','correspondence length differs from declared size',6);
  }
  const body = envelope.sub(length);
  const fingerprint = digest(bytes.subarray(0,-32));
  if (!timingSafeEqual(fingerprint,envelope.take(32))) {
    throw new MatchError('invalid','correspondence checksum mismatch',bytes.length - 32);
  }
  envelope.finish();
  const match = body.reference('fixture');
  const primary = body.reference('primary device');
  const backup = body.reference('backup device');
  const count = int(body.u16(),'correspondence pair count',0,maxPairs);
  const pairs: CorrespondencePair[] = [];
  const used = new Set<string>();
  for (let index = 0; index < count; index += 1) {
    const primarySequence = int(body.u16(),'primary sequence',1,MAX_EVENTS);
    const backupSequence = int(body.u16(),'backup sequence',1,MAX_EVENTS);
    const token = primarySequence + ':' + backupSequence;
    if (used.has(token)) {
      throw new MatchError('invalid','duplicate correspondence pair');
    }
    used.add(token);
    pairs.push({ primarySequence,backupSequence });
  }
  body.finish();
  if (primary === backup) {
    throw new MatchError('invalid','correspondence needs two distinct devices');
  }
  return { match,primary,backup,pairs,fingerprint:fingerprint.toString('hex') };
}

export function compileCorrespondence(value: unknown): Buffer {
  const data = object(value,'correspondence record');
  const pairs = list(data.pairs,'correspondence pair',0,maxPairs).map((entry): CorrespondencePair => {
    const pair = object(entry,'correspondence pair');
    return {
      primarySequence:int(pair.primarySequence,'primary sequence',1,MAX_EVENTS),
      backupSequence:int(pair.backupSequence,'backup sequence',1,MAX_EVENTS),
    };
  });
  return encodeCorrespondence({
    match:key(data.match,'fixture reference'),
    primary:key(data.primary,'primary device reference'),
    backup:key(data.backup,'backup device reference'),
    pairs,
  });
}

export function isCorrespondence(bytes: Buffer): boolean {
  return bytes.length >= 4 && bytes.subarray(0,4).toString('ascii') === 'PSCR';
}

export { MAX_BUNDLE };
