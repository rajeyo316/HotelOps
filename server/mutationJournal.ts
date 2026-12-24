import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { diffHotelMinutes } from '../src/shared/time.ts';

export interface MutationReceipt {
  statusCode: number;
  hotelTime: string | null;
  outcomeVerified?: boolean;
}

type Entry =
  | { key: string; state: 'pending'; conflicts: string[]; hotelTime: string | null }
  | { key: string; state: 'acknowledged'; receipt: MutationReceipt; conflicts: string[] }
  | { key: string; state: 'rejected' };

export function mutationDigest(...parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** Write-ahead records hold only hashed IDs, state and an acknowledgement timestamp. */
export class MutationJournal {
  constructor(private readonly file: string) {}

  public claim(key: string, conflicts: string[], hotelTime: string | null): 'new' | 'pending' | MutationReceipt {
    return this.exclusively(() => {
      const entries = this.readEntries();
      const previous = entries.get(key);
      if (previous?.state === 'acknowledged') return previous.receipt;
      if (previous?.state === 'pending' || [...entries.values()].some((entry) =>
        entry.state === 'pending' && entry.conflicts.some((conflict) => conflicts.includes(conflict))
      )) return 'pending';
      this.append({ key, state: 'pending', conflicts, hotelTime });
      return 'new';
    });
  }

  public acknowledge(key: string, receipt: MutationReceipt): void {
    this.exclusively(() => {
      const pending = this.readEntries().get(key);
      if (pending?.state === 'pending') {
        this.append({ key, state: 'acknowledged', receipt, conflicts: pending.conflicts });
      }
    });
  }

  public reject(key: string): void {
    this.exclusively(() => this.append({ key, state: 'rejected' }));
  }

  public reopenUnverifiedAcknowledgement(key: string, recordedAt: string, observedAt: string): boolean {
    return this.exclusively(() => {
      const previous = this.readEntries().get(key);
      if (previous?.state !== 'acknowledged' || previous.receipt.outcomeVerified ||
          previous.receipt.hotelTime !== recordedAt || (diffHotelMinutes(recordedAt, observedAt) ?? -1) < 3) {
        return false;
      }
      this.append({ key, state: 'rejected' });
      return true;
    });
  }

  public activeConflicts(hotelTime: string | null, duration: number): Set<string> {
    const active = new Set<string>();
    for (const entry of this.readEntries().values()) {
      if (entry.state === 'rejected') continue;
      const started = entry.state === 'pending' ? entry.hotelTime : entry.receipt.hotelTime;
      const elapsed = diffHotelMinutes(started, hotelTime);
      if (elapsed === null || elapsed < duration) entry.conflicts.forEach((key) => active.add(key));
    }
    return active;
  }

  public reconcileObserved(proofs: ReadonlySet<string>, observedAt: string, minimumElapsed: number): void {
    const confirmed = (entry: Entry): entry is Exclude<Entry, { state: 'rejected' }> => {
      if (entry.state === 'rejected' ||
          (entry.state === 'acknowledged' && (minimumElapsed !== 0 || entry.receipt.outcomeVerified)) ||
          !entry.conflicts.some((key) => proofs.has(key))) return false;
      const started = entry.state === 'pending' ? entry.hotelTime : entry.receipt.hotelTime;
      const elapsed = diffHotelMinutes(started, observedAt);
      return elapsed !== null && elapsed >= minimumElapsed;
    };
    if (![...this.readEntries().values()].some(confirmed)) return;
    this.exclusively(() => {
      for (const entry of this.readEntries().values()) {
        if (!confirmed(entry)) continue;
        this.append({
          key: entry.key,
          state: 'acknowledged',
          receipt: {
            statusCode: 200,
            hotelTime: entry.state === 'acknowledged' ? entry.receipt.hotelTime
              : minimumElapsed === 0 ? observedAt : entry.hotelTime,
            outcomeVerified: true,
          },
          conflicts: entry.conflicts,
        });
      }
    });
  }

  private readEntries(): Map<string, Entry> {
    let contents = '';
    try {
      contents = readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const entries = new Map<string, Entry>();
    for (const line of contents.split('\n')) {
      if (!line) continue;
      const entry = JSON.parse(line) as Entry;
      if (!entry || !/^[a-f0-9]{64}$/.test(entry.key) ||
          !['pending', 'rejected', 'acknowledged'].includes(entry.state) ||
          (entry.state !== 'rejected' && !Array.isArray(entry.conflicts)) ||
          (entry.state === 'acknowledged' && (!entry.receipt || !Number.isInteger(entry.receipt.statusCode)))) {
        throw new Error('Invalid HotelOps journal record; review local state before resuming writes.');
      }
      entries.set(entry.key, entry);
    }
    return entries;
  }

  private append(entry: Entry): void {
    appendFileSync(this.file, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600, flush: true });
  }

  private exclusively<T>(operation: () => T): T {
    const lock = this.file + '.lock';
    const fd = openSync(lock, 'wx', 0o600);
    try {
      writeFileSync(fd, String(process.pid));
      return operation();
    } finally {
      closeSync(fd);
      unlinkSync(lock);
    }
  }
}
