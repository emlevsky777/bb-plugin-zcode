import { randomUUID } from 'node:crypto';
import { record, string } from './errors.ts';
import { NativeProcess } from './process.ts';
import type { SessionOwnership, SessionRoute } from './session-ownership.ts';
import type { BridgeServices } from './bridge.ts';
import type { executionOptions } from './options.ts';

export type ForkOperation = { id: string; source: string; entity: string; commandId: string;
  phase: 'reserved' | 'dispatched' | 'rejected' | 'committed' | 'released'; child?: string; issuerGeneration: string };

export async function requestConversationFork(services: BridgeServices, execution: ReturnType<typeof executionOptions>,
  source: string, id: string, entity: string, cwd: string, preferences: Record<string, unknown>): Promise<ForkOperation> {
  if (!services.ownership || !services.prepareIssuer) throw Error('Cross-bridge ownership unavailable');
  const ownership = services.ownership(), route = ownership.session(source);
  if (!route || route.cwd !== cwd) throw Error('Verified source workspace/lineage unavailable; no native fork sent');
  const saved = ownership.operation(id) as ForkOperation | undefined;
  if (saved?.phase === 'released') {
    if (saved.source !== source || saved.entity !== entity) throw Error('Fork operation identity conflict');
    return saved;
  }
  const key = ownership.key(route.store, source), owner = ownership.owner(key);
  if (!owner) throw Error('Source ownership not established; no cold fallback');
  if (owner.phase === 'running') {
    // A listener failure is an unresolved owner, never permission to go cold.
    return await ownership.route(key, { type: 'fork', source, id, entity }) as ForkOperation;
  }
  // Reserved has no native runtime yet. The same atomic claim used by resume
  // excludes a live bridge and supersedes a dead generation before spawn.
  const setup = await services.prepareIssuer(execution, source);
  let native: NativeProcess | undefined;
  const create = (launch: typeof setup.launch) => {
    const child = new NativeProcess(launch, 1, null, message => {
      if (message.method === 'session/requestRuntimePreferences') child.write({ id: message.id, result: preferences });
      else if (message.method === 'interaction/requestProviderRuntimeHeaders') child.write({ id: message.id, result: { headersApplied: false, errorMessage: 'Cold fork issuer sends no model input' } });
      else if ('id' in message && 'method' in message) child.write({ id: message.id, error: { code: -32601, message: 'Unsupported issuer interaction' } });
    }, () => {});
    native = child; return child;
  };
  try {
    native = setup.start ? await setup.start(create) : create(setup.launch);
    await setup.configure(native);
    services.observe?.({ event: 'cold-fork-issuer', source, operation: id, bridgePid: process.pid, pid: native.child.pid, nativePid: native.nativePid });
    await native.request('session/resume', { sessionId: source, workspace: { workspacePath: cwd, workspaceKey: cwd }, toolDenylist: execution.toolDenylist });
    return await forkOwnedSession(ownership, native, source, route, id, entity);
  } finally {
    if (native) {
      const remaining = await native.close();
      services.observe?.({ event: 'cold-fork-issuer-settled', source, operation: id, pid: native.child.pid, remaining, probes: native.cleanupObservations });
      if (remaining) throw Error('Cold issuer settlement unconfirmed; no destination attach');
    }
  }
}

// Only the owner of the source may invoke this function. An operation is durable
// before dispatch; an unknown outcome is queried rather than sent a second time.
export async function forkOwnedSession(ownership: SessionOwnership, child: Pick<NativeProcess, 'request'>,
  source: string, route: SessionRoute, id: string, entity: string, reconciling = false): Promise<ForkOperation> {
  const key = ownership.key(route.store, source), owner = ownership.owner(key);
  if (!owner || owner.phase !== 'running') throw Error('Source ownership unresolved');
  if (!reconciling) for (const pending of ownership.pending(source)) {
    if (pending.id !== id) await forkOwnedSession(ownership, child, source, route, pending.id, pending.entity, true);
  }
  let operation = ownership.operation(id) as ForkOperation | undefined;
  if (operation && (operation.source !== source || operation.entity !== entity)) throw Error('Fork operation identity conflict');
  if (!operation) {
    operation = { id, source, entity, commandId: randomUUID(), phase: 'reserved', issuerGeneration: owner.generation };
    ownership.saveOperation(id, operation);
  }
  if (operation.phase === 'released') return operation;
  if (operation.phase === 'rejected') throw Error('Fork was rejected before commit; a new explicit action may retry');
  if (operation.phase === 'dispatched') {
    const queried = record(await child.request('v4/commands/query', { commands: [{ sessionId: source, commandId: operation.commandId }] }));
    const result = Array.isArray(queried.results) ? record(queried.results[0]) : {};
    const factKey = record(result.key ?? {});
    if (factKey.sessionId !== source || factKey.commandId !== operation.commandId) throw Error('Native command fact identity unresolved');
    const fact = record(result.result ?? {});
    if (fact.status === 'rejected') { operation.phase = 'rejected'; ownership.saveOperation(id, operation); throw Error('Native command facts confirm a rejected fork; a new action may retry'); }
    if (fact.status !== 'accepted' || record(fact.result ?? {}).type !== 'forkAssistant') throw Error('Fork outcome unknown; reconcile native command facts before another fork/attach');
    operation.child = string(record(fact.result).sessionId); operation.phase = 'committed';
    ownership.saveOperation(id, operation);
  }
  if (operation.phase === 'reserved') {
    // rowsRange addresses the durable entity, not a row ID from a stale epoch.
    let range: Record<string, unknown>, target: Record<string, unknown> | undefined, beforeRowId: number | undefined;
    let revision: unknown, epoch: unknown;
    for (;;) {
      range = record(await child.request('v4/conversation/rowsRange', { sessionId: source, clientMode: 'desktop-continuous', limit: 200, ...(beforeRowId === undefined ? {} : { beforeRowId }) }));
      revision ??= range.atRevision; epoch ??= range.atLogEpoch;
      if (revision !== range.atRevision || epoch !== range.atLogEpoch) throw Error('Source changed during boundary lookup; no native fork sent');
      const rows = Array.isArray(range.rows) ? range.rows.map(record) : [];
      const candidates = rows.filter(row => row.kind === 'assistantText' && (entity === ':tip' || row.entityId === entity) && record(row.actions ?? {}).canFork === true);
      target = entity === ':tip' ? candidates.at(-1) : candidates[0];
      if (target || range.hasMore !== true) break;
      const cursor = Math.min(...rows.map(row => Number(row.rowId)));
      if (!Number.isSafeInteger(cursor) || beforeRowId !== undefined && cursor >= beforeRowId) throw Error('Native boundary pagination did not advance');
      beforeRowId = cursor;
    }
    if (!target) { operation.phase = 'rejected'; ownership.saveOperation(id, operation); throw Error('Selected completed boundary unavailable; no native fork sent'); }
    operation.issuerGeneration = owner.generation;
    operation.phase = 'dispatched'; ownership.saveOperation(id, operation);
    const ack = record(await child.request('v4/command', { commandId: operation.commandId, clientId: 'bb-zcode', sessionId: source,
      type: 'forkAssistant', payload: { target: { rowId: target.rowId, entityId: target.entityId } }, issuedAt: Date.now(),
      baseRevision: range.atRevision, baseLogEpoch: range.atLogEpoch }));
    if (ack.status === 'rejected') { operation.phase = 'rejected'; ownership.saveOperation(id, operation); throw Error('Native fork rejected; source history unchanged'); }
    if (ack.status !== 'accepted' || record(ack.result ?? {}).type !== 'forkAssistant') throw Error('Native fork acknowledgment is unknown; reconcile command facts before retry');
    operation.child = string(record(ack.result).sessionId); operation.phase = 'committed';
    ownership.saveOperation(id, operation);
  }
  const childId = string(operation.child);
  if (childId === source) throw Error('Native fork did not return a separate identity; preserve operation for reconciliation');
  ownership.register(childId, route);
  if (operation.issuerGeneration !== owner.generation) {
    operation.phase = 'released';
    ownership.recoverReleased(key, operation.issuerGeneration, childId, operation);
    return operation;
  }
  // A new issuer after a bridge death reconciles the known committed child only
  // after the old supervisor settled. It never dispatches a second fork.
  ownership.resident(key, childId);
  const closed = record(await child.request('session/close', { sessionId: childId }));
  if (closed.closed !== true) throw Error('Issuer child release unconfirmed; retain operation and reconcile before attach');
  operation.phase = 'released'; ownership.released(key, childId, operation);
  return operation;
}
