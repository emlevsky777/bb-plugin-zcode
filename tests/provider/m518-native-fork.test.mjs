import {nativeReference} from './native-reference.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

// Execute pinned installed functions, never the native entrypoint. The VM owns
// all records and injected ports; it cannot access owner sessions or a model.
const {source,fn} = nativeReference();
function take(start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a, start); return source.slice(a, b);
}
function run(code, ports = {}) {
  const c = vm.createContext({ ...ports }); vm.runInContext(code, c); return c;
}
const plain = x => JSON.parse(JSON.stringify(x));
const named = (f, name) => f;

test('M518 native exact command query preserves persisted input facts and explicit unknown outcomes', async () => {
  const methods = take('async queryOne(t){', 'decide(t){').replace('}async lookupExact', '},async lookupExact');
  const c = run('globalThis.inbox={' + methods + '};');
  let releases = 0, persisted = null;
  Object.assign(c.inbox, { keyGates: { acquire: async () => () => releases++ }, keyGateKey: () => 'key', bucketKey: () => 'source',
    inFlight: new Map(), liveInputs: new Map(), settled: new Map(), host: { lookupTranscriptCommand: async () => persisted } });
  const key = { sessionId: 'source', commandId: 'replacement-input' };
  assert.deepEqual(plain(await c.inbox.queryOne(key)), { key, result: 'unknown' });
  persisted = { status: 'accepted', result: { type: 'inputAccepted', inputId: key.commandId, delivery: 'startNow' } };
  assert.deepEqual(plain(await c.inbox.queryOne(key)), { key, result: persisted });
  persisted = { status: 'rejected', reasonCode: 'controlled-rejection' };
  assert.deepEqual(plain(await c.inbox.queryOne(key)), { key, result: persisted });
  assert.equal(releases, 3);
});

test('M518 native CAS guard rejects missing revision, stale epoch/revision and unavailable row', () => {
  const sets = take('P_n=new Set(', 'q3s=');
  const c = run('let ' + sets.slice(0, -1) + ';' + fn('eqc') + '; globalThis.guard={' + take('decide(t){', 'requestConflict(t,n){') + '};');
  c.guard.host = {getRevision: () => 7, getLogEpoch: () => 'current'};
  const envelope = {commandId:'fork', sessionId:'source', type:'forkAssistant', baseRevision:7, baseLogEpoch:'current'};
  assert.equal(c.guard.decide(envelope).kind, 'execute');
  for (const [patch, reason] of [[{baseRevision:undefined},'proto.missingBaseRevision'],
    [{baseLogEpoch:'old'},'proto.staleLogEpoch'],[{baseRevision:6},'proto.staleRevision']])
    assert.equal(c.guard.decide({...envelope,...patch}).ack.reasonCode, reason);
  c.guard.host.validateRowTarget = () => ({verdict:'reject',reasonCode:'guard.actionUnavailable'});
  assert.equal(c.guard.decide(envelope).ack.reasonCode, 'guard.actionUnavailable');
});

test('M518 native atomic commit rolls back every fault point and reuses durable command identity', async () => {
  // Transaction/storage ports are controlled in-memory records. The actual
  // native method, fault ordering, identity check and dedup branch execute.
  const db = { records:new Map(), saved:null, exec(sql) {
    if(sql==='begin immediate')this.saved=new Map(this.records);
    if(sql==='rollback')this.records=this.saved;
    if(sql==='commit')this.saved=null;
  }};
  const c = run('globalThis.store={' + take('async commitForkBundle(t){','async commitMessageBundle(t){').replace('}writeForkBundle', '},writeForkBundle') + '};', {
    SZ:(d)=>[...d.records.values()].filter(x=>x.type==='v4/command_fact'),
    rJr:x=>x.data.ack.result.sessionId, Qse:(d,id)=>d.records.get(id), r:named, $7s: new Function('r',fn('$7s')+';return $7s;')(named),
    Kje:(d,x)=>{d.records.set(x.id,x);return x;}, lU:(d,x)=>d.records.set(x.id,x),
    xZ:(d,x)=>d.records.set(x.id,x), XN:(d,x)=>d.records.set(x.id,x),
    Emt:()=>{}, Qvn:()=>{},
  });
  const bundle={child:{id:'child',parentID:'parent'},messages:[{info:{id:'message',sessionID:'child',role:'user'},parts:[{id:'part',sessionID:'child',messageID:'message',type:'text'}]}],
    entries:[{id:'origin',sessionID:'child',type:'fork-origin'}],commandFact:{parentSessionId:'parent',sourceCommandId:'one',
      ack:{commandId:'one',result:{type:'forkAssistant',sessionId:'child'}}}};
  let fault;
  Object.assign(c.store,{db,throwBeforeWrite(){},maybeThrowForkCommitFault(stage){if(stage===fault)throw Error(stage);}});
  for(fault of ['afterChild','afterMessages','afterGoal','afterEntries','afterInput','afterCommandFact','beforeCommit']) {
    await assert.rejects(c.store.commitForkBundle(bundle),new RegExp(fault)); assert.equal(db.records.size,0);
  }
  fault=undefined; await c.store.commitForkBundle(bundle); const size=db.records.size;
  assert.equal((await c.store.commitForkBundle(bundle)).id,'child'); assert.equal(db.records.size,size);
  await assert.rejects(c.store.commitForkBundle({...bundle,child:{id:'other',parentID:'wrong'}}),/identity is invalid/);
  assert.equal(db.records.get('origin').type,'fork-origin');
});

test('M518 native stable fork selects contiguous completed boundary, never later B', () => {
  const c = run(fn('Hyc'), { Zg: message => new Error(message) });
  const rows = ['uA', 'A', 'uB', 'B'].map((id, i) => ({ info: { id, role: i % 2 ? 'assistant' : 'user' } }));
  const target = { orderedMessageIds: ['uA', 'A'], boundaryMessageId: 'A' };
  assert.deepEqual(plain(c.Hyc(rows, target)), rows.slice(0, 2));
  for (const bad of [ { ...target, boundaryMessageId: 'B' },
    { ...target, orderedMessageIds: ['A', 'A'] },
    { orderedMessageIds: ['uA', 'B'], boundaryMessageId: 'B' },
    { orderedMessageIds: ['uA'], boundaryMessageId: 'uA' } ])
    assert.throws(() => c.Hyc(rows, bad));
  assert.throws(() => c.Hyc(rows.map(x => x.info.id === 'A' ? {info: {...x.info, error: 'failed'}} : x), target));
});

test('M518 native registration starts child in issuer with inherited parent, then close removes only child', async () => {
  const calls = [], cache = new Map([['parent', ['source']], ['child', ['copied']]]);
  const durable = new Map([['parent', {history: ['A', 'B']}], ['child', {history: ['A'], artifact: 'ref'}]]);
  const parent = { workspace: {workspacePath: '/fixture'}, app: { sessionId: 'parent' } };
  const child = { app: { runtime: {
    beginShutdown: () => calls.push('shutdown'), stopActiveForegroundExecution: () => calls.push('stop') },
    getMode: () => 'yolo', getModel: () => '', getThoughtLevel: () => 'high',
    resume: async () => calls.push('resume-in-issuer'), readTarget: async () => ({status: 'active'}),
    updateTargetStatus: async s => calls.push(s), close: async () => calls.push('app-close') },
    eventStore: {deleteSession: async id => cache.delete(id)}, unsubscribe: () => calls.push('unsubscribe') };
  const host = {sessions: new Map([['parent', parent]]), deps: {env:{}}, v4Gateway: {
    releaseSessionProjection: async id => calls.push('projection:' + id),
    finishSessionRelease: async id => calls.push('finished:' + id) } };
  const c = run(fn('tHc') + fn('IVe'), {
    HKn:x=>x, r: named, qee: async (_, id) => durable.get(id), C1e: x => x,
    y8e: async () => [], pZn: async (h, request, id, persisted, inheritance) => {
      assert.equal(inheritance.kind, 'inherit'); assert.equal(inheritance.parent, parent);
      assert.equal(request.workspace, parent.workspace); assert.equal(persisted, true);
      h.sessions.set(id, child); return child;
    }, dH: async (_, f) => f(), EF: async () => ({}),
    _Jn: () => {}, xJn: () => {}, o6t: async () => calls.push('finalize'),
  });
  await c.tHc(host, parent, {forkedSessionId: 'child', parentSessionId: 'parent'}, {runtimeConfig: {mode: 'yolo', model: '', thoughtLevel: 'high'}});
  assert.equal(host.sessions.get('child'), child); assert.ok(calls.includes('resume-in-issuer'));
  await c.IVe(host, 'child', 'close');
  assert.equal(host.sessions.has('child'), false); assert.equal(host.sessions.get('parent'), parent);
  assert.equal(cache.has('child'), false); assert.deepEqual(durable.get('child'), {history: ['A'], artifact: 'ref'});
  assert.ok(calls.includes('paused')); // close is not goal-status preserving.
  assert.ok(calls.includes('finished:child')); assert.ok(!calls.includes('finished:parent'));
  // Destination resumes from the retained durable port after issuer release.
  assert.deepEqual(plain(durable.get('child').history), ['A']);
});

test('M518 native post-commit child-start failure preserves committed identity and records failure', async () => {
  const entries = [], settled = [];
  const c = run(fn('DZn')+fn('jBi'), {
    r: named, S1e: id => 'input:' + id, cZn: async () => {throw Error('registration failed');},
  });
  const host = {sessions: new Map(), deps: {sessionStore: {
    settleSessionInput: async x => settled.push(x), saveSessionEntry: async x => entries.push(x),
  }}};
  const committed = {forkedSessionId: 'committed-child', parentSessionId: 'source'};
  await c.DZn(host, {app: {sessionId: 'source'}}, committed, {commandId: 'one-command', runtimeConfig: {}});
  assert.equal(committed.forkedSessionId, 'committed-child'); assert.equal(entries.length, 1);
  assert.equal(entries[0].type, 'v4/fork_start_failure');
  assert.equal(entries[0].data.registrationRequired, true);
  assert.equal(settled[0].status, 'failed');
});

test('M518 native close can fail after removal; not-ready and persistence mismatch are not successful close', async () => {
  const c = run(fn('IVe') + fn('Q4i'), {
    dHc:(actual,expected)=>expected===undefined||actual===expected, r: named, Ds: (_, x) => x, vmn: {}, Ip: (e, id) => {
      if (!e.ready || !e.sessions.has(id)) throw Error('runtimeNotReady'); return e.sessions.get(id);
    }, u6t: async (e, id) => c.IVe(e, id, 'close'), _Jn: () => {}, xJn: () => {}, o6t: async () => {},
  });
  const h = {ready: false, sessions: new Map([['child', {persistence: 'immediate'}]])};
  await assert.rejects(c.Q4i(h, {sessionId: 'child'}), /runtimeNotReady/);
  h.ready = true; assert.equal((await c.Q4i(h, {sessionId: 'child', expectedPersistence: 'deferred'})).closed, false);
  h.sessions.set('child', {app: {runtime: {beginShutdown() {}}, close: async () => {throw Error('partial release');}}, eventStore: {deleteSession: async () => {}}});
  await assert.rejects(c.Q4i(h, {sessionId: 'child'}), /Session runtime release failed/);
  assert.equal(h.sessions.has('child'), false); // Map absence alone is insufficient.
});
