// Cross-bridge metadata only. Native databases and Desktop storage are untouched.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, realpathSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { createServer, connect } from 'node:net';
import type { Server } from 'node:net';
import { execFileSync } from 'node:child_process';
import { classifyOwnedGroup } from './process.ts';

export type OwnershipToken = { database: string; key: string; generation: string };
type Owner = { generation: string; bridge: string; endpoint: string; phase: 'reserved' | 'running' | 'settled' | 'released'; pgid?: number };
export type SessionRoute = { store: string; threadId: string; cwd: string };
export function processIdentity(pid = process.pid): string | null {
  try {
    const text = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'pid=,lstart='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }).trim();
    return text ? text.replace(/\s+/g, ' ') : null;
  } catch { return null; }
}
export function legacySourceReleased(root: string, session: string): boolean {
  // First attachment of a pre-protocol binding requires positive old cleanup
  // evidence and absence of every old bridge that could still spawn/resume.
  // Metadata absence alone never authorizes a second native runtime.
  try {
    const events = readFileSync(join(root, 'service-evidence.ndjson'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const stopped = events.some(event => event.event === 'stop-settled-probes' && event.sessionId === session &&
      Array.isArray(event.probes) && event.probes.some((probe: { code?: string; classification?: string }) => probe.code === 'ESRCH' || probe.classification === 'absent'));
    const starts = events.filter(event => event.event === 'native-startup' && event.service === false && !event.ownershipGeneration);
    if (!stopped || !starts.length) return false;
    return starts.every(event => {
      if (!Number.isSafeInteger(event.pid) || !Number.isSafeInteger(event.bridgePid) || event.bridgePid <= 1 || classifyOwnedGroup(event.pid) !== 'absent') return false;
      try { process.kill(event.bridgePid, 0); return false; }
      catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
    });
  } catch { return false; }
}
export class SessionOwnership {
  readonly database: string;
  private db: DatabaseSync;
  private server: Server | undefined;
  private endpoint = '';
  private bridge = processIdentity()!;
  private closing: Promise<void> | undefined;
  constructor(root: string) {
    mkdirSync(root, { recursive: true });
    this.database = join(realpathSync(root), 'session-ownership.sqlite');
    this.db = new DatabaseSync(this.database);
    this.db.exec('PRAGMA busy_timeout=1000; CREATE TABLE IF NOT EXISTS owners (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS operations (id TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS routes (id TEXT PRIMARY KEY, value TEXT NOT NULL)');
  }
  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  owner(key: string): Owner | undefined {
    const row = this.db.prepare('SELECT value FROM owners WHERE key=?').get(key);
    return row ? JSON.parse(String(row.value)) : undefined;
  }
  key(store: string, session: string): string { return JSON.stringify([realpathSync(store), session]); }
  session(id: string): SessionRoute | undefined {
    const row = this.db.prepare('SELECT value FROM routes WHERE id=?').get(id);
    return row ? JSON.parse(String(row.value)) : undefined;
  }
  register(id: string, route: SessionRoute): void {
    this.transaction(() => {
      const previous = this.session(id);
      if (previous && JSON.stringify(previous) !== JSON.stringify(route)) throw Error('Native lineage identity conflict');
      this.db.prepare('INSERT OR REPLACE INTO routes VALUES (?,?)').run(id, JSON.stringify(route));
    });
  }
  context(id: string, threadId: string): void {
    this.transaction(() => {
      const route = this.session(id);
      if (!route) throw Error('Unknown native lineage');
      this.db.prepare('UPDATE routes SET value=? WHERE id=?').run(JSON.stringify({ ...route, threadId }), id);
    });
  }
  forkAttempt(base: string): string {
    return this.transaction(() => {
      const pointer = this.operation(`attempt:${base}`) as { id: string } | undefined;
      const previous = pointer && this.operation(pointer.id) as { phase: string } | undefined;
      if (pointer && previous?.phase !== 'rejected') return pointer.id;
      const id = randomUUID();
      this.db.prepare('INSERT OR REPLACE INTO operations VALUES (?,?)').run(`attempt:${base}`, JSON.stringify({ id }));
      return id;
    });
  }
  resident(sourceKey: string, childId: string): void {
    this.transaction(() => {
      const source = this.owner(sourceKey), route = this.session(childId);
      if (!source || source.phase !== 'running' || !route) throw Error('Issuer ownership is unresolved');
      const key = this.key(route.store, childId), previous = this.owner(key);
      if (previous && previous.generation !== source.generation) throw Error('Child already has another owner');
      this.db.prepare('INSERT OR REPLACE INTO owners VALUES (?,?)').run(key, JSON.stringify(source));
    });
  }
  released(sourceKey: string, childId: string, operation?: { id: string }): void {
    this.transaction(() => {
      const source = this.owner(sourceKey), route = this.session(childId);
      if (!source || !route) throw Error('Unknown child ownership');
      const key = this.key(route.store, childId), child = this.owner(key);
      if (child?.generation !== source.generation) throw Error('Child generation changed');
      this.db.prepare('UPDATE owners SET value=? WHERE key=?').run(JSON.stringify({ ...child, phase: 'released' }), key);
      if (operation) this.db.prepare('INSERT OR REPLACE INTO operations VALUES (?,?)').run(operation.id, JSON.stringify(operation));
    });
  }
  async listen(handle: (key: string, operation: unknown) => Promise<unknown>): Promise<void> {
    if (this.server) return;
    // Short AF_UNIX pathname, unique to this bridge lifetime. No service process.
    this.endpoint = join('/tmp', `bb-zco-${createHash('sha256').update(this.database).digest('hex').slice(0, 12)}-${randomUUID().slice(0, 8)}.sock`);
    const server = createServer(socket => {
      let buffer = '', accepted = false;
      socket.setEncoding('utf8');
      socket.on('error', () => {});
      socket.on('data', chunk => {
        if (accepted) return;
        buffer += chunk;
        if (!buffer.includes('\n')) return;
        accepted = true;
        void (async () => {
          try {
            const request = JSON.parse(buffer.slice(0, buffer.indexOf('\n')));
            const owner = this.owner(request.key);
            if (!owner || owner.bridge !== this.bridge || owner.generation !== request.generation || owner.phase === 'settled') throw Error('Ownership generation changed; reconcile');
            const result = await handle(request.key, request.operation);
            socket.end(JSON.stringify({ result }) + '\n');
          } catch (error) { socket.end(JSON.stringify({ error: error instanceof Error ? error.message : 'Ownership operation failed' }) + '\n'); }
        })();
      });
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(this.endpoint, resolve); });
    this.server = server;
  }
  claim(key: string): OwnershipToken {
    return this.transaction(() => {
      const owner = this.owner(key);
      if (owner) {
        const pid = Number(owner.bridge.split(' ')[0]);
        const bridgeAlive = processIdentity(pid) === owner.bridge;
        const settled = owner.phase === 'released' || owner.phase === 'settled' && owner.pgid !== undefined && classifyOwnedGroup(owner.pgid) === 'absent';
        // A reserved claim can be superseded after its bridge dies: supervisor
        // registration is a CAS before spawn, so a delayed launch cannot run.
        if (!settled && !(owner.phase === 'reserved' && !bridgeAlive)) throw Error('Native session has an owner or unresolved settlement; route/reconcile before attach');
        if (settled) this.db.prepare('INSERT OR REPLACE INTO operations VALUES (?,?)').run(`settled:${key}:${owner.generation}`, JSON.stringify({ settled: true }));
      }
      const generation = randomUUID();
      this.db.prepare('INSERT OR REPLACE INTO owners VALUES (?,?)').run(key, JSON.stringify({ generation, bridge: this.bridge, endpoint: this.endpoint, phase: 'reserved' } satisfies Owner));
      return { database: this.database, key, generation };
    });
  }
  recoverReleased(sourceKey: string, previousGeneration: string, childId: string, operation: { id: string }): void {
    this.transaction(() => {
      if (!this.operation(`settled:${sourceKey}:${previousGeneration}`)) throw Error('Prior issuer settlement unproven');
      const source = this.owner(sourceKey), route = this.session(childId);
      if (!source || !route) throw Error('Unknown recovered child');
      const key = this.key(route.store, childId), child = this.owner(key);
      if (child && child.generation !== previousGeneration) throw Error('Recovered child has another owner; reconcile its handoff');
      this.db.prepare('INSERT OR REPLACE INTO owners VALUES (?,?)').run(key, JSON.stringify({ ...source, phase: 'released' }));
      this.db.prepare('INSERT OR REPLACE INTO operations VALUES (?,?)').run(operation.id, JSON.stringify(operation));
    });
  }
  // Used only when no supervisor was created. A generation cannot retire another.
  abandon(token: OwnershipToken): void {
    this.transaction(() => {
      const owner = this.owner(token.key);
      if (owner?.generation === token.generation && owner.phase === 'reserved') this.db.prepare('DELETE FROM owners WHERE key=?').run(token.key);
    });
  }
  operation(id: string): unknown {
    const row = this.db.prepare('SELECT value FROM operations WHERE id=?').get(id);
    return row ? JSON.parse(String(row.value)) : undefined;
  }
  pending(source: string): { id: string; entity: string }[] {
    return this.db.prepare('SELECT value FROM operations').all().flatMap(row => {
      const value = JSON.parse(String(row.value));
      return value.source === source && ['dispatched', 'committed'].includes(value.phase) ? [{ id: String(value.id), entity: String(value.entity) }] : [];
    });
  }
  saveOperation(id: string, value: unknown): void {
    this.transaction(() => this.db.prepare('INSERT OR REPLACE INTO operations VALUES (?,?)').run(id, JSON.stringify(value)));
  }
  async route(key: string, operation: unknown): Promise<unknown> {
    const owner = this.owner(key);
    if (!owner || owner.phase === 'settled') throw Error('Source requires cold reconciliation');
    return new Promise((resolve, reject) => {
      const socket = connect(owner.endpoint);
      let buffer = '';
      socket.setEncoding('utf8');
      socket.on('connect', () => socket.write(JSON.stringify({ key, generation: owner.generation, operation }) + '\n'));
      socket.on('data', chunk => { buffer += chunk; });
      socket.on('error', reject);
      socket.on('end', () => {
        try { const response = JSON.parse(buffer); if (response.error) reject(Error(response.error)); else resolve(response.result); }
        catch { reject(Error('Owner reply lost; reconcile saved operation before retry')); }
      });
      socket.setTimeout(60_000, () => { socket.destroy(); reject(Error('Owner operation outcome unknown; reconcile before retry')); });
    });
  }
  close(): Promise<void> {
    return this.closing ??= (async () => {
      if (this.server) await new Promise<void>((resolve, reject) => this.server!.close(error => error ? reject(error) : resolve()));
      this.db.close();
    })();
  }
}
