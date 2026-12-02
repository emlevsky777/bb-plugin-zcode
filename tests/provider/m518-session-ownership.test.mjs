import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { classifyOwnedGroup } from '../../src/process.ts';
import { NativeProcess } from '../../src/process.ts';
import { SessionOwnership } from '../../src/session-ownership.ts';
import { forkOwnedSession } from '../../src/conversation-fork.ts';

async function worker(root, skills) {
  const child = fork(resolve('tests/provider/m518-ownership-worker.mjs'), [root, skills], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; });
  const first = await Promise.race([once(child, 'message'), once(child, 'exit').then(() => { throw Error(stderr); })]);
  assert.equal(first[0].skillRootKey, skills);
  let ordinal = 0;
  return { child, async rpc(type, fields = {}) {
    const id = ++ordinal;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.off('message', receive); reject(Error(`worker timeout ${type}: ${stderr}`)); }, 15000);
      function receive(message) {
        if (message.id !== id) return;
        clearTimeout(timer); child.off('message', receive);
        if (message.error) reject(Error(message.error)); else resolve(message.result);
      }
      child.on('message', receive); child.send({ id, type, ...fields });
    });
  } };
}
test('M518 atomic multi-process claim, warm owner routing, stale generation and bridge-death settlement', async () => {
  const root = mkdtempSync(join(tmpdir(), 'zcode-m518-ownership-'));
  const a = await worker(root, 'skills-A'), b = await worker(root, 'skills-B');
  let pgid, oldEndpoint;
  try {
    // Both bridges share one plugin-data root and begin together. The kernel
    // write lock plus committed row, not either worker's map/PID, selects one.
    const claims = await Promise.allSettled([a.rpc('claim'), b.rpc('claim')]);
    assert.equal(claims.filter(r => r.status === 'fulfilled').length, 1);
    const index = claims.findIndex(r => r.status === 'fulfilled'), owner = [a, b][index], other = [a, b][1 - index];
    const token = claims[index].value;
    const started = await owner.rpc('spawn', { token }); pgid = started.pgid;
    assert.equal(classifyOwnedGroup(pgid), 'live');
    assert.equal((await other.rpc('route', { operation: 'durable-fork-1' })).issuer, owner.child.pid);
    assert.deepEqual(await other.rpc('route', { operation: 'durable-fork-1' }), await other.rpc('route', { operation: 'durable-fork-1' }));
    await assert.rejects(other.rpc('claim'), /owner or unresolved/);
    oldEndpoint = (await other.rpc('owner')).endpoint;
    owner.child.kill('SIGKILL'); await once(owner.child, 'exit');
    // EOF invokes the existing supervisor. Until its positive durable
    // settlement AND group absence, every contender must remain excluded.
    let successor;
    for (let n = 0; n < 300; n++) {
      try { successor = await other.rpc('claim'); break; }
      catch (error) { assert.match(String(error), /owner or unresolved/); }
      await delay(25);
    }
    assert.ok(successor); assert.equal(classifyOwnedGroup(pgid), 'absent');
    assert.deepEqual(await other.rpc('settlement', { generation: token.generation }), { settled: true });
    assert.notEqual(successor.generation, token.generation);
    await other.rpc('abandon', { token });
    assert.equal((await other.rpc('owner')).generation, successor.generation);
    await other.rpc('spawn', { token: successor });
    assert.equal(await other.rpc('release', { token: successor }), 0);
  } finally {
    for (const w of [a, b]) if (w.child.exitCode === null && w.child.signalCode === null) await w.rpc('close');
    if (pgid) assert.equal(classifyOwnedGroup(pgid), 'absent');
    if (oldEndpoint) try { unlinkSync(oldEndpoint); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    rmSync(root, { recursive: true, force: true });
  }
});

test('M518 unknown native commit and partial child close retain one operation across issuer settlement', async () => {
  const root = mkdtempSync(join(tmpdir(), 'zcode-m518-commit-')), ownership = new SessionOwnership(root);
  const source = 'source', route = { store: root, threadId: 'canonical', cwd: root }, key = ownership.key(root, source), processes = [];
  ownership.register(source, route);
  async function start(token) {
    const native = new NativeProcess({ executable: process.execPath, args: [resolve('tests/provider/fake-v4.mjs')], cwd: root, env: process.env, ownership: token }, 1, null, () => {}, () => {}, 1000, () => {});
    processes.push(native); await native.request('runtime/capabilities', {}); return native;
  }
  let dispatches = 0, queries = 0, closeCalls = 0;
  const fake = { async request(method, params) {
    if (method === 'v4/conversation/rowsRange') return { rows: [{ kind: 'assistantText', entityId: 'A', rowId: 7, actions: { canFork: true } }], atRevision: 42, atLogEpoch: 'fresh-epoch', hasMore: false };
    if (method === 'v4/command') { dispatches++; assert.equal(params.baseRevision, 42); throw Error('reply lost after native commit'); }
    if (method === 'v4/commands/query') { queries++; return { results: [{ key: params.commands[0], result: { status: 'accepted', result: { type: 'forkAssistant', sessionId: 'known-child' } } }] }; }
    if (method === 'session/close') { closeCalls++; if (closeCalls === 1) throw Error('partial child close after map removal'); return { closed: false }; }
    throw Error(method);
  } };
  try {
    const first = await start(ownership.claim(key));
    await assert.rejects(forkOwnedSession(ownership, fake, source, route, 'operation', 'A'), /reply lost/);
    assert.equal(ownership.operation('operation').phase, 'dispatched');
    await assert.rejects(forkOwnedSession(ownership, fake, source, route, 'operation', 'A'), /partial child close/);
    assert.equal(ownership.operation('operation').child, 'known-child');
    const childKey = ownership.key(root, 'known-child');
    assert.throws(() => ownership.claim(childKey), /owner or unresolved/);
    await assert.rejects(forkOwnedSession(ownership, fake, source, route, 'operation', 'A'), /release unconfirmed/);
    assert.equal(dispatches, 1); assert.equal(queries, 1);
    assert.equal(await first.close(), 0);
    const second = await start(ownership.claim(key));
    const recovered = await forkOwnedSession(ownership, fake, source, route, 'operation', 'A');
    assert.equal(recovered.child, 'known-child'); assert.equal(recovered.phase, 'released');
    assert.equal(ownership.owner(childKey).phase, 'released');
    assert.equal(closeCalls, 2, 'new issuer does not reopen or close the old child');
    const destination = await start(ownership.claim(childKey));
    assert.equal(dispatches, 1, 'no second fork after commit/close uncertainty');
    assert.equal(await destination.close(), 0); assert.equal(await second.close(), 0);
  } finally {
    for (const native of processes) { assert.equal(await native.close(), 0); assert.equal(classifyOwnedGroup(native.child.pid), 'absent'); }
    await ownership.close(); rmSync(root, { recursive: true, force: true });
  }
});
