import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync, realpathSync, renameSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { api } from './helpers.mjs';
import ts from 'typescript';
import { BRIDGE_REQUEST_METHODS } from '@get-bb/plugin-sdk/provider-bridge';
import { fork } from 'node:child_process';
import { once } from 'node:events';
const { classifyOwnedGroup, NativeProcess, NativeRequestTimeout } = api;
import { bundleReader } from '../../scripts/provider/compat-level0.mjs';
const options = { permissionMode: 'full', permissionScope: 'full', approvalReviewer: null, permissionEscalation: null, model: 'GLM-5.3', reasoningLevel: 'max' };
async function until(read) { for (let n = 0; n < 2000; n++) { const value = read(); if (value) return value; await delay(5); } throw Error('fixture barrier not reached'); }
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'zcode-m518-protocol-'))), data = join(root, 'provider'), cwd = join(root, 'workspace'), runtimes = [], bridges = [];
  mkdirSync(cwd); writeFileSync(join(cwd, 'sentinel'), 'shared-files-are-preserved');
  const builtin = join(root, 'builtin.json'); writeFileSync(builtin, '{}');
  function bridge(key) {
    const auth = new api.ReadOnlyAuth(join(root, 'missing-synthetic')); auth.read = () => ({ apiKey: 'SYNTHETIC' });
    const runtime = api.createNativeServices(data, { auth, discovery: () => ({ installed: true, supported: true }),
      paths: { executable: process.execPath, script: resolve('tests/provider/m518-native-fixture.mjs'), builtin }, configure: native => native.request('runtime/capabilities', {}).then(() => {}) });
    runtime.services.validateSelection = async () => {};
    for (const name of ['prepare', 'prepareFork']) {
      const original = runtime.services[name];
      runtime.services[name] = async (...args) => ({ ...await original(...args), mentionCatalogue: async () => ({ skills: [] }) });
    }
    runtimes.push(runtime);
    const output = [], bridge = api.createZCodeBridge(runtime.services, message => output.push(message)); bridges.push(bridge);
    let ordinal = 0;
    const rpc = async (method, params) => {
      const id = ++ordinal; bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      return until(() => output.find(message => message.id === id));
    };
    const result = async (method, params) => { const response = await rpc(method, params); assert.equal(response.error, undefined, JSON.stringify({ response, errors: output.filter(message => message.method === 'error') })); return response.result; };
    return { runtime, output, rpc, result, key };
  }
  const context = (threadId, extra = {}) => ({ ...options, envVars: { BB_THREAD_ID: threadId }, instructions: 'CURRENT_' + threadId, ...extra });
  const start = (threadId, extra = {}) => ({ threadId, cwd, instructionMode: 'append', dynamicTools: [], disallowedTools: [], options: context(threadId, extra) });
  const state = id => { const route = runtimes[0].services.ownership().session(id); return JSON.parse(readFileSync(join(route.store, 'db.sqlite.fixture.json'), 'utf8'))[id]; };
  const events = id => { const route = runtimes[0].services.ownership().session(id); const path = join(route.store, 'fixture.ndjson'); return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []; };
  let request = 0;
  async function input(b, threadId, id, text, opts = context(threadId)) {
    const before = b.output.filter(message => message.params?.deltas?.some(delta => delta.kind === 'turn.boundary')).length;
    await b.result('turn/start', { threadId, providerThreadId: id, clientRequestId: 'creq_' + String(++request).padStart(10, 'a').replaceAll('0', 'b').replaceAll('1', 'c'), options: opts, input: [{ type: 'text', text, mentions: [] }] });
    await until(() => b.output.filter(message => message.params?.deltas?.some(delta => delta.kind === 'turn.boundary')).length > before);
    return b.output.flatMap(message => message.params?.deltas ?? []).filter(delta => delta.kind === 'turn.boundary').at(-1).providerCheckpointId;
  }
  const stop = (b, threadId, id) => b.result('thread/stop', { threadId, providerThreadId: id, activeTurnId: null, intent: 'release' });
  async function close() {
    for (const bridge of bridges) await bridge.close();
    for (const runtime of runtimes) await runtime.close();
    assert.equal(readFileSync(join(cwd, 'sentinel'), 'utf8'), 'shared-files-are-preserved');
    if (process.env.M518_KEEP_FIXTURE) console.log('fixture-root', root);
    else rmSync(root, { recursive: true, force: true });
  }
  return { root, data, cwd, bridge, context, start, state, events, input, stop, close };
}

test('M518 selected durable A beyond 60/200 rows, warm/cold routing and source/child history independence', async () => {
  const f = fixture(), a = f.bridge('skills-A'), b = f.bridge('skills-B');
  try {
    await a.result('skills/configure', { roots: [] });
    await b.result('skills/configure', { roots: [{ id: 'B', path: f.root, skills: [] }] });
    const source = (await a.result('thread/start', f.start('parent'))).providerThreadId;
    const checkpoint = await f.input(a, 'parent', source, 'A'); assert.ok(checkpoint);
    for (let n = 0; n < 72; n++) await f.input(a, 'parent', source, 'B_' + n);
    const before = b.output.length;
    const alias = join(f.root, 'workspace-alias'); symlinkSync(f.cwd, alias);
    const child = (await b.result('thread/fork', { ...f.start('child'), cwd: alias, sourceProviderThreadId: source, sourceProviderCheckpointId: checkpoint })).providerThreadId;
    const attached = f.events(child).filter(event => event.type === 'resume' && event.id === child).at(-1);
    assert.deepEqual(attached.workspace, { workspacePath: f.cwd, workspaceKey: f.cwd });
    assert.equal(attached.cwd, f.cwd, 'native workspace/auth context and process cwd use the same effective directory');
    assert.equal(b.output.slice(before).some(message => message.params?.deltas?.some(delta => delta.kind === 'item.open')), false, 'no replay of inherited prefix');
    assert.equal(f.state(child).messages.length, 2); assert.equal(f.state(source).messages.length, 146);
    await f.input(b, 'child', child, 'CHILD_C'); await f.input(a, 'parent', source, 'PARENT_D');
    assert.equal(f.state(child).messages.some(message => message.parts[0].text.includes('B_')), false);
    assert.equal(f.state(source).messages.some(message => message.parts[0].text.includes('CHILD_C')), false);
    await f.stop(a, 'parent', source); await f.stop(b, 'child', child);
    const c = f.bridge('cold-C');
    await c.result('thread/resume', { ...f.start('parent'), providerThreadId: source });
    await c.result('thread/resume', { ...f.start('child'), cwd: alias, providerThreadId: child });
    assert.deepEqual(f.events(child).filter(event => event.type === 'resume' && event.id === child).at(-1).workspace,
      { workspacePath: f.cwd, workspaceKey: f.cwd });
    await f.input(c, 'child', child, 'COLD_CHILD'); await f.input(c, 'parent', source, 'COLD_PARENT');
    await f.stop(c, 'parent', source);
    const coldChild = (await b.result('thread/fork', { ...f.start('cold-child'), sourceProviderThreadId: source, sourceProviderCheckpointId: checkpoint })).providerThreadId;
    assert.equal(f.state(coldChild).messages.length, 2);
    const bad = await b.rpc('thread/fork', { ...f.start('bad'), sourceProviderThreadId: source, sourceProviderCheckpointId: JSON.stringify(['zcode-checkpoint', 1, source, 'missing']) });
    assert.ok(bad.error);
    const count = f.events(source).filter(event => event.type === 'fork-committed').length;
    const different = await b.rpc('thread/fork', { ...f.start('other-workspace'), cwd: f.root, sourceProviderThreadId: source, sourceProviderCheckpointId: checkpoint });
    assert.ok(different.error); assert.equal(f.events(source).filter(event => event.type === 'fork-committed').length, count);
  } finally { await f.close(); }
});

test('M518 native-staged later edit, canonical rebind, first-start reply loss, new first edit and instruction delivery', async () => {
  const f = fixture(), a = f.bridge('A'), b = f.bridge('B');
  try {
    const canonical = 'canonical', source = (await a.result('thread/start', f.start(canonical))).providerThreadId;
    const checkpoint = await f.input(a, canonical, source, 'ORIGINAL_A'); await f.input(a, canonical, source, 'ORIGINAL_B');
    const stage = canonical + ':rewind:lease';
    const staged = (await b.result('thread/fork', { ...f.start(stage), options: f.context(canonical), sourceProviderThreadId: source, sourceProviderCheckpointId: checkpoint })).providerThreadId;
    assert.equal(existsSync(join(f.data, 'sessions', encodeURIComponent(stage), 'bb-binding.json')), false);
    assert.equal(f.state(source).messages.length, 4, 'prepare preserves source suffix');
    const edited = (await b.result('thread/fork', { ...f.start(canonical), sourceProviderThreadId: staged })).providerThreadId;
    await f.input(b, canonical, edited, 'REPLACEMENT_B');
    assert.ok(f.state(edited).messages.some(message => message.parts[0].text.includes('ORIGINAL_A')));
    assert.equal(f.state(edited).messages.some(message => message.parts[0].text.includes('ORIGINAL_B')), false);
    const blockCount = id => f.state(id).messages.filter(message => message.info.role === 'user').map(message => message.parts[0].text).join('\n').split('[bb session instructions]').length - 1;
    assert.equal(blockCount(edited), 1, 'later edit retains applicable inherited block once');
    await b.result('thread/discard', { threadId: stage, providerThreadId: staged }); await b.result('thread/discard', { threadId: stage, providerThreadId: staged });
    await f.stop(b, canonical, edited); const c = f.bridge('cold');
    await c.result('thread/resume', { ...f.start(canonical), providerThreadId: edited }); await f.input(c, canonical, edited, 'COLD_LATER');
    assert.equal(blockCount(edited), 1);
    const firstOptions = f.context(canonical, { instructions: 'NEW_FIRST_INSTRUCTIONS' });
    const fresh = await c.result('thread/start', { ...f.start(canonical), options: firstOptions });
    const recovered = await c.result('thread/start', { ...f.start(canonical), options: firstOptions });
    assert.equal(recovered.providerThreadId, fresh.providerThreadId, 'lost construction response before input reuses identity');
    assert.notEqual(fresh.providerThreadId, edited);
    await f.input(c, canonical, fresh.providerThreadId, 'FIRST_CORRECTED', firstOptions);
    assert.equal(f.state(fresh.providerThreadId).messages.length, 2);
    assert.ok(f.state(fresh.providerThreadId).messages[0].parts[0].text.includes('NEW_FIRST_INSTRUCTIONS'));
    assert.equal(f.state(fresh.providerThreadId).messages[0].parts[0].text.includes('CURRENT_canonical'), false, 'old frozen block is not inherited');
    await f.stop(c, canonical, fresh.providerThreadId);
    const d = f.bridge('cold-first'); await d.result('thread/resume', { ...f.start(canonical), options: firstOptions, providerThreadId: fresh.providerThreadId });
    await f.input(d, canonical, fresh.providerThreadId, 'COLD_FIRST', firstOptions); assert.equal(blockCount(fresh.providerThreadId), 1);
    const next = await d.result('thread/start', { ...f.start(canonical), options: firstOptions }); assert.notEqual(next.providerThreadId, fresh.providerThreadId);
    await f.input(d, canonical, next.providerThreadId, 'SECOND_FIRST_CORRECTED', firstOptions);
    assert.ok(f.state(source)); assert.ok(f.state(edited)); assert.ok(f.state(fresh.providerThreadId));
    assert.equal(f.events(source).filter(event => event.type === 'input' && event.text.endsWith('FIRST_CORRECTED')).length, 2);
  } finally { await f.close(); }
});

for (const state of ['warm', 'cold']) test(`M518 first-edit acceptance write gap: ${state} start publishes only fresh identity and history`, async () => {
  const f = fixture(), a = f.bridge('A'), name = 'canonical';
  try {
    const original = (await a.result('thread/start', f.start(name))).providerThreadId;
    await f.input(a, name, original, 'ORIGINAL');
    const prepare = a.runtime.services.prepare;
    a.runtime.services.prepare = async (...args) => ({ ...await prepare(...args), inputAccepted: () => {} });
    const first = (await a.result('thread/start', f.start(name))).providerThreadId;
    await f.input(a, name, first, 'FIRST_REPLACEMENT');
    assert.equal(a.runtime.services.pendingStart(name, f.cwd), true);
    const file = join(f.data, 'sessions', name, 'bb-binding.json'), binding = JSON.parse(readFileSync(file, 'utf8'));
    const knowledge = JSON.parse(readFileSync(binding.knowledgeFile, 'utf8'));
    assert.equal(binding.inputCommandId, undefined, 'the first command ID has one authoritative record');
    assert.ok(f.state(first).rows.some(row => row.kind === 'turnHeader' && row.sourceCommandId === knowledge.commandId));
    a.runtime.services.prepare = prepare;
    if (state === 'cold') await f.stop(a, name, first);
    const next = state === 'cold' ? f.bridge('B') : a, before = next.output.length;
    const second = (await next.result('thread/start', f.start(name))).providerThreadId;
    assert.notEqual(second, first);
    assert.ok(next.output.slice(before).filter(message => message.method === 'thread/identity').every(message => message.params.providerThreadId === second), 'no previous identity published before reconciliation');
    await f.input(next, name, second, 'SECOND_REPLACEMENT');
    const users = id => f.state(id).messages.filter(message => message.info.role === 'user').map(message => message.parts[0].text);
    assert.equal(users(first).length, 1); assert.ok(users(first)[0].endsWith('FIRST_REPLACEMENT'));
    assert.equal(users(second).length, 1); assert.ok(users(second)[0].endsWith('SECOND_REPLACEMENT'));
    assert.equal(users(second)[0].includes('FIRST_REPLACEMENT'), false);
    assert.equal(users(original).length, 1);
    await f.stop(next, name, second);
    const cold = f.bridge('cold-next'); await cold.result('thread/resume', { ...f.start(name), providerThreadId: second });
    await f.input(cold, name, second, 'COLD_CONTINUATION');
    assert.equal(users(second).join('\n').split('[bb session instructions]').length - 1, 1);
  } finally { await f.close(); }
});

test('M518 first-edit catalogue rejection preserves fresh state paths, instructions, retry input and cold identity', async () => {
  const f = fixture(), b = f.bridge('A'), name = 'canonical', opts = f.context(name, { instructions: 'NEW_POLICY' });
  try {
    const original = (await b.result('thread/start', f.start(name))).providerThreadId;
    await f.input(b, name, original, 'ORIGINAL');
    const prepare = b.runtime.services.prepare; let reject = true;
    b.runtime.services.prepare = async (...args) => {
      const setup = await prepare(...args);
      if (reject) { reject = false; setup.validateSnapshot = () => []; }
      return setup;
    };
    const failure = await b.rpc('thread/start', { ...f.start(name), options: opts });
    assert.match(failure.error.message, /working ZCode catalogue/);
    const file = join(f.data, 'sessions', name, 'bb-binding.json'), paths = JSON.parse(readFileSync(file, 'utf8'));
    assert.ok(paths.knowledgeFile && paths.backgroundFile);
    assert.notEqual(paths.knowledgeFile, join(f.data, 'sessions', name, 'bb-session-knowledge.json'));
    const id = (await b.result('thread/start', { ...f.start(name), options: opts })).providerThreadId;
    const retry = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(retry.knowledgeFile, paths.knowledgeFile); assert.equal(retry.backgroundFile, paths.backgroundFile);
    await f.input(b, name, id, 'REPLACEMENT', opts);
    assert.equal(f.state(id).messages.length, 2);
    assert.ok(f.state(id).messages[0].parts[0].text.includes('NEW_POLICY'));
    assert.equal(f.state(id).messages[0].parts[0].text.includes('CURRENT_canonical'), false);
    assert.equal(f.state(original).messages.length, 2);
    await f.stop(b, name, id); const cold = f.bridge('cold');
    const resumed = await cold.result('thread/resume', { ...f.start(name), options: opts, providerThreadId: id });
    assert.equal(resumed.providerThreadId, id); await f.input(cold, name, id, 'COLD_RETRY', opts);
    const texts = f.state(id).messages.filter(message => message.info.role === 'user').map(message => message.parts[0].text).join('\n');
    assert.equal(texts.split('NEW_POLICY').length - 1, 1);
    assert.equal(b.output.some(message => message.method === 'error'), false);
  } finally { await f.close(); }
});

for (const mode of ['delivered', 'warm', 'cold', 'unknown-cold', 'unsent-cold', 'direct-turn']) test(`M518 first-command outcome and instruction delivery agree: ${mode}`, async () => {
  const f = fixture(), b = f.bridge('A'), name = 'canonical';
  const request = NativeProcess.prototype.request, dispatching = api.SessionKnowledge.prototype.dispatching, rejected = api.SessionKnowledge.prototype.rejected;
  const failedOptions = f.context(name, { instructions: 'STALE_POLICY' }), options = f.context(name, { instructions: 'REPLACEMENT_POLICY' });
  let commandId;
  try {
    const original = (await b.result('thread/start', f.start(name))).providerThreadId;
    await f.input(b, name, original, 'ORIGINAL');
    const id = (await b.result('thread/start', { ...f.start(name), options: failedOptions })).providerThreadId;
    const bindingFile = join(f.data, 'sessions', name, 'bb-binding.json'), binding = JSON.parse(readFileSync(bindingFile, 'utf8'));
    const path = join(b.runtime.services.ownership().session(id).store, 'db.sqlite.fixture.json');
    const fact = () => { const data = JSON.parse(readFileSync(path, 'utf8')); data[id].facts[commandId] = { status: 'rejected' }; writeFileSync(path, JSON.stringify(data)); };
    if (mode === 'unsent-cold') {
      api.SessionKnowledge.prototype.dispatching = function (id) { commandId = id; throw Error('controlled failure before dispatch'); };
      // Model death before error cleanup: only the production preparation write
      // survived. Recovery must classify that record as provably unsent.
      api.SessionKnowledge.prototype.rejected = () => {};
    }
    NativeProcess.prototype.request = async function (method, params) {
      if (method === 'v4/command' && params.type === 'sendText' && params.payload.text.endsWith('FAILED')) {
        commandId = params.commandId; assert.ok(params.payload.text.includes('STALE_POLICY'));
        if (mode !== 'unknown-cold') fact();
        if (mode === 'delivered') return { status: 'rejected' };
        throw new NativeRequestTimeout();
      }
      return request.call(this, method, params);
    };
    const failed = await b.rpc('turn/start', { threadId: name, providerThreadId: id, options: failedOptions, clientRequestId: 'creq_bbcdefffff', input: [{ type: 'text', text: 'FAILED', mentions: [] }] });
    assert.ok(failed.error); assert.equal(f.state(id).messages.length, 0);
    api.SessionKnowledge.prototype.dispatching = dispatching; api.SessionKnowledge.prototype.rejected = rejected;
    const persisted = JSON.parse(readFileSync(binding.knowledgeFile, 'utf8'));
    if (mode !== 'delivered') { assert.equal(persisted.commandId, commandId); assert.equal(persisted.commandPhase, mode === 'unsent-cold' ? 'prepared' : 'dispatched'); }
    const cold = ['cold', 'unknown-cold', 'unsent-cold', 'delivered'].includes(mode);
    if (mode !== 'delivered' && cold) await f.stop(b, name, id);
    const retry = cold ? f.bridge('cold') : b;
    const skill = join(f.root, 'current-skill'); mkdirSync(skill); writeFileSync(join(skill, 'SKILL.md'), '---\nname: current-policy\ndescription: Current replacement skill.\n---\nUse the current policy.');
    await retry.result('skills/configure', { roots: [{ id: 'current', path: skill, skills: [{ name: 'current-policy', description: 'Current replacement skill.' }] }] });
    if (mode === 'unknown-cold') {
      const before = retry.output.length, unknown = await retry.rpc('thread/start', { ...f.start(name), options });
      assert.match(unknown.error.message, /input outcome unknown/);
      assert.equal(retry.output.slice(before).some(message => message.method === 'thread/identity'), false);
      assert.equal(JSON.parse(readFileSync(binding.knowledgeFile, 'utf8')).commandId, commandId);
      assert.equal(f.state(id).messages.length, 0); fact();
    }
    if (mode !== 'direct-turn') assert.equal((await retry.result('thread/start', { ...f.start(name), options })).providerThreadId, id);
    await f.input(retry, name, id, 'RETRIED', options);
    const users = f.state(id).messages.filter(message => message.info.role === 'user').map(message => message.parts[0].text);
    assert.equal(users.length, 1); assert.ok(users[0].includes('REPLACEMENT_POLICY')); assert.ok(users[0].includes('current-policy'));
    assert.equal(users[0].includes('STALE_POLICY'), false); assert.equal(users[0].split('[bb session instructions]').length - 1, 1);
    assert.equal(f.state(original).messages.length, 2);
    await f.stop(retry, name, id); const continued = f.bridge('continued');
    await continued.result('thread/resume', { ...f.start(name), options, providerThreadId: id });
    await f.input(continued, name, id, 'COLD_CONTINUATION', options);
    assert.equal(f.state(id).messages.filter(message => message.info.role === 'user').map(message => message.parts[0].text).join('\n').split('[bb session instructions]').length - 1, 1);
    assert.equal(JSON.parse(readFileSync(bindingFile, 'utf8')).inputCommandId, undefined);
  } finally { NativeProcess.prototype.request = request; api.SessionKnowledge.prototype.dispatching = dispatching; api.SessionKnowledge.prototype.rejected = rejected; await f.close(); }
});

for (const mode of ['warm', 'cold']) test(`M518 accepted first input with lost BB acceptance: ${mode} retry never resubmits ambiguous work`, async () => {
  const map = JSON.parse(bundleReader('/Applications/bb.app')('Contents/Resources/app.asar/node_modules/bb-app/server/dist/start-server.js.map'));
  const source = map.sourcesContent[map.sources.findIndex(path => path.endsWith('/services/threads/turn-retry.ts'))];
  const parsed = ts.createSourceFile('turn-retry.ts', source, ts.ScriptTarget.Latest, true);
  const declaration = parsed.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'retryInput'); assert.ok(declaration);
  const retryInput = new Function('wasFailedTurnInputAccepted', ts.transpile(declaration.getText(parsed), { target: ts.ScriptTarget.ES2022 }) + ';return retryInput;')(() => false);
  const f = fixture(), b = f.bridge('A'), name = 'canonical', request = NativeProcess.prototype.request;
  const input = [{ type: 'text', text: 'PERFORM_ONCE', mentions: [] }];
  const turn = (id, clientRequestId, input) => ({ threadId: name, providerThreadId: id, options: f.context(name), clientRequestId, input });
  try {
    const original = (await b.result('thread/start', f.start(name))).providerThreadId; await f.input(b, name, original, 'ORIGINAL');
    const id = (await b.result('thread/start', f.start(name))).providerThreadId, before = b.output.length; let lost, dropped = 0;
    NativeProcess.prototype.request = async function (method, params) {
      if (method === 'v4/command' && params.type === 'sendText' && !lost) {
        lost = params.commandId; const handler = this.onMessage;
        this.onMessage = (message, generation) => { if (message.method === 'v4/conversation/frame' && !dropped) { dropped++; return; } handler(message, generation); };
        await request.call(this, method, params); await until(() => dropped); throw new NativeRequestTimeout();
      }
      return request.call(this, method, params);
    };
    assert.ok((await b.rpc('turn/start', turn(id, 'creq_abcdabcdab', input))).error);
    assert.equal(b.output.slice(before).some(message => message.params?.deltas?.some(delta => delta.kind === 'input.accepted')), false);
    const retry = retryInput({}, { failed: { request: { input } }, threadId: name, continuation: 'Please continue.' });
    let bridge = b;
    if (mode === 'cold') { await f.stop(b, name, id); bridge = f.bridge('cold'); await bridge.result('thread/resume', { ...f.start(name), providerThreadId: id }); }
    for (const clientRequestId of ['creq_deabdeabde', 'creq_efabefabef']) {
      const response = await bridge.rpc('turn/start', turn(id, clientRequestId, retry.input));
      assert.match(response.error?.message ?? '', /acceptance was not reported to BB/);
    }
    assert.equal(f.state(id).messages.filter(message => message.info.role === 'user').length, 1);
    assert.equal(new Set(f.events(id).filter(event => event.type === 'input' && event.id === id).map(event => event.command)).size, 1);
    const file = JSON.parse(readFileSync(join(f.data, 'sessions', name, 'bb-binding.json'), 'utf8')).knowledgeFile;
    const knowledge = JSON.parse(readFileSync(file, 'utf8')); assert.equal(knowledge.clientRequestId, 'creq_abcdabcdab'); assert.equal(knowledge.acceptanceReported, false);
    assert.match((await bridge.rpc('turn/start', turn(id, 'creq_abcdabcdab', input))).error.message, /already accepted/);
    // A deliberate ordinary new user turn is not the ambiguous hidden retry.
    await f.input(bridge, name, id, 'GENUINE_NEW_TURN');
    assert.equal(f.state(id).messages.filter(message => message.info.role === 'user').length, 2);
    const next = (await bridge.result('thread/start', f.start(name))).providerThreadId; assert.notEqual(next, id);
    await f.input(bridge, name, next, 'LEGITIMATE_FIRST_EDIT');
    assert.equal(f.state(original).messages.filter(message => message.info.role === 'user').length, 1);
  } finally { NativeProcess.prototype.request = request; await f.close(); }
});

for (const mode of ['direct', 'stable-root', 'after-start']) test(`M518 rejected direct retry resolves selected skill before expansion: ${mode}`, async () => {
  const f = fixture(), b = f.bridge('A'), name = 'canonical', request = NativeProcess.prototype.request, root = join(f.root, 'skills'); mkdirSync(root);
  const make = label => { const path = join(root, label); mkdirSync(path); writeFileSync(join(path, 'SKILL.md'), '---\nname: policy\n---\n' + label); return { id: label, path, skills: [{ name: 'policy', description: label }] }; };
  try {
    const original = (await b.result('thread/start', f.start(name))).providerThreadId; await f.input(b, name, original, 'ORIGINAL');
    const stale = make('old-policy'), current = mode === 'stable-root' ? { ...stale, path: join(root, 'current-policy') } : make('current-policy');
    await b.result('skills/configure', { roots: [mode === 'stable-root' ? { ...stale, path: root } : stale] });
    const id = (await b.result('thread/start', f.start(name))).providerThreadId;
    NativeProcess.prototype.request = async function (method, params) {
      if (method === 'v4/command' && params.type === 'sendText' && params.payload.text.endsWith('FAILED')) {
        const path = join(b.runtime.services.ownership().session(id).store, 'db.sqlite.fixture.json'), data = JSON.parse(readFileSync(path, 'utf8'));
        data[id].facts[params.commandId] = { status: 'rejected' }; writeFileSync(path, JSON.stringify(data)); throw new NativeRequestTimeout();
      }
      return request.call(this, method, params);
    };
    const turn = (clientRequestId, input) => b.rpc('turn/start', { threadId: name, providerThreadId: id, options: f.context(name), clientRequestId, input });
    assert.ok((await turn('creq_aabbccddee', [{ type: 'text', text: 'FAILED', mentions: [] }])).error);
    if (mode === 'stable-root') renameSync(stale.path, current.path); else await b.result('skills/configure', { roots: [current] });
    if (mode === 'after-start') assert.equal((await b.result('thread/start', f.start(name))).providerThreadId, id);
    const response = await turn('creq_bbccddeeaa', [{ type: 'text', text: '$policy RETRIED', visibility: 'agent-only', mentions: [{ start: 0, end: 7, resource: { kind: 'command', name: 'policy', trigger: '$', source: 'skill', origin: 'project', label: 'policy', argumentHint: null } }] }]); assert.equal(response.error, undefined);
    const users = f.state(id).messages.filter(message => message.info.role === 'user'); assert.equal(users.length, 1);
    const text = users[0].parts[0].text; assert.equal(text.includes(stale.path), false); assert.ok(text.split(join(current.path, 'SKILL.md')).length - 1 >= 2, 'block and explicit selected-skill file instruction use current file');
  } finally { NativeProcess.prototype.request = request; await f.close(); }
});

test('M518 fork excludes a live reservation and reclaims that reservation after its bridge exits before supervisor spawn', async () => {
  const f = fixture(), b = f.bridge('B'), parent = 'parent'; let worker;
  try {
    const source = (await b.result('thread/start', f.start(parent))).providerThreadId;
    const checkpoint = await f.input(b, parent, source, 'A'); await f.stop(b, parent, source);
    const ownership = b.runtime.services.ownership(), route = ownership.session(source), key = ownership.key(route.store, source);
    worker = fork(resolve('tests/provider/m518-ownership-worker.mjs'), [f.data, 'other-skills', key], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    await once(worker, 'message');
    const call = request => new Promise(resolve => { worker.once('message', resolve); worker.send(request); });
    const claimed = await call({ id: 1, type: 'claim' }); assert.equal(claimed.error, undefined);
    const attempt = { ...f.start('child'), sourceProviderThreadId: source, sourceProviderCheckpointId: checkpoint };
    const refused = await b.rpc('thread/fork', attempt); assert.match(refused.error.message, /owner or unresolved settlement/);
    assert.equal(ownership.owner(key).generation, claimed.result.generation);
    assert.equal(f.events(source).filter(event => event.type === 'resume' && event.id === source).length, 0);
    const exit = once(worker, 'exit'); await call({ id: 2, type: 'close' }); await exit;
    assert.equal(ownership.owner(key).phase, 'reserved');
    const child = (await b.result('thread/fork', attempt)).providerThreadId;
    assert.notEqual(child, source); assert.equal(f.state(child).messages.length, 2);
    assert.notEqual(ownership.owner(key).generation, claimed.result.generation);
    assert.equal(f.events(source).filter(event => event.type === 'resume' && event.id === source).length, 1);
    assert.equal(f.events(source).filter(event => event.type === 'fork-committed').length, 1);
  } finally {
    if (worker?.connected) { const exit = once(worker, 'exit'); worker.send({ id: 3, type: 'close' }); await exit; }
    await f.close();
  }
});

test('M518 fallback stop by staging ID before settlement, after prepare reply loss and repeated discard', async () => {
  const f = fixture(), a = f.bridge('A'), b = f.bridge('B');
  try {
    const canonical = 'canonical', barrier = join(f.root, 'fork-reply'), sourceOptions = f.context(canonical, { envVars: { BB_THREAD_ID: canonical, M518_FORK_BARRIER: barrier } });
    const source = (await a.result('thread/start', { ...f.start(canonical), options: sourceOptions })).providerThreadId;
    const checkpoint = await f.input(a, canonical, source, 'A', sourceOptions); await f.input(a, canonical, source, 'B', sourceOptions);
    const original = JSON.stringify(f.state(source).messages), stage = canonical + ':rewind:lost-before';
    const pending = b.rpc('thread/fork', { ...f.start(stage), options: f.context(canonical), sourceProviderThreadId: source, sourceProviderCheckpointId: checkpoint });
    await until(() => f.events(source).find(event => event.type === 'fork-committed'));
    const stopped = b.result('thread/stop', { threadId: stage, providerThreadId: stage, intent: 'release', activeTurnId: null });
    await until(() => b.runtime.services.ownership().operation('stage:' + stage)?.cleanupRequested); writeFileSync(barrier, 'release');
    assert.ok((await pending).error); await stopped;
    const ownership = b.runtime.services.ownership(), state = ownership.operation('stage:' + stage), operation = ownership.operation(state.operation);
    assert.equal(state.discarded, true); assert.equal(operation.phase, 'released'); assert.equal(ownership.owner(ownership.key(ownership.session(operation.child).store, operation.child)).phase, 'released');
    assert.equal(b.output.some(message => message.method === 'thread/identity' && message.params.threadId === stage), false);
    await b.result('thread/discard', { threadId: stage, providerThreadId: operation.child }); await b.result('thread/discard', { threadId: stage, providerThreadId: operation.child });
    const stage2 = canonical + ':rewind:lost-after';
    const prepared = await b.result('thread/fork', { ...f.start(stage2), options: f.context(canonical), sourceProviderThreadId: source, sourceProviderCheckpointId: checkpoint });
    await b.result('thread/stop', { threadId: stage2, providerThreadId: stage2, intent: 'release', activeTurnId: null });
    assert.equal(b.runtime.services.releasedSession(prepared.providerThreadId), true);
    await b.result('thread/discard', { threadId: stage2, providerThreadId: prepared.providerThreadId });
    assert.equal(JSON.stringify(f.state(source).messages), original); assert.equal(f.events(source).filter(event => event.type === 'fork-committed').length, 2);
  } finally { await f.close(); }
});

test('M518 installed BB host and adapter drive prepare/commit and first edit through the real bridge, including construction failures', async () => {
  const f = fixture(), a = f.bridge('A'), b = f.bridge('B');
  const map = JSON.parse(readFileSync('/Applications/bb.app/Contents/Resources/app.asar.unpacked/node_modules/bb-app/host-daemon/dist/start-host-daemon.js.map', 'utf8'));
  function source(suffix) { const i = map.sources.findIndex(path => path.endsWith(suffix)); assert.ok(i >= 0); return ts.createSourceFile(suffix, map.sourcesContent[i], ts.ScriptTarget.Latest, true); }
  function node(file, name) { let found; function visit(n) { if (n.name?.getText(file) === name) found = n; ts.forEachChild(n, visit); } visit(file); assert.ok(found, name); return found.getText(file); }
  const js = code => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const adapterSource = source('agent-runtime/src/bridge-protocol-adapter.ts'), runtimeSource = source('agent-runtime/src/runtime.ts');
  const adapter = new Function('BRIDGE_REQUEST_METHODS', 'options', 'effectiveFork', 'deltaAssembler', 'handshake',
    js(node(adapterSource, 'toBridgeWireOptions') + '\n' + node(adapterSource, 'sessionConstructionParams') + '\nconst target={' + node(adapterSource, 'buildCommandPlan') + '};') + ';return target;')
    (BRIDGE_REQUEST_METHODS, { id: 'own-zcode' }, () => 'checkpoint', {}, { mcpServers: { http: false } });
  adapter.capabilities = { supportsFork: true };
  const identities = new Map(), stagedThreadRewinds = new Map(), wires = [], turns = [], proc = { adapter, identity: { threadIds: new Set() }, child: {} };
  let loseStart = false, historyReplaced = false, failCommit = true;
  const prepareFork = b.runtime.services.prepareFork;
  b.runtime.services.prepareFork = async (...args) => {
    const setup = await prepareFork(...args);
    if (args[2].threadId === args[2].canonical) {
      assert.equal(historyReplaced, true, 'canonical rebind follows the simulated BB history transaction');
      if (failCommit) { failCommit = false; return { ...setup, configure: async child => { await setup.configure(child); throw Error('after history replacement'); } }; }
    }
    return setup;
  };
  const ports = {
    hasChildProcessExited: () => false, threadIdentityRegistry: { getProviderThreadId: thread => identities.get(thread), registerThreadProvider: ({ threadId }) => { identities.delete(threadId); proc.identity.threadIds.add(threadId); }, forgetThread() {} },
    sendCommand: async ({ message }) => { wires.push(message); const value = await b.result(message.method, message.params); if (loseStart && message.method === 'thread/start') { loseStart = false; throw Error('start reply lost before identity'); } return value; },
    ignoredJsonRpcResultSchema: {}, FAILED_CONSTRUCTION_RELEASE_TIMEOUT_MS: 1000, options: { workspacePath: f.cwd, onStderr() {} }, stagedThreadRewinds,
    runThreadOperation: ({ work }) => Promise.resolve().then(work), resolveProviderProcessKey: () => 'bridge-B', runtime: { ensureProvider: async () => {}, runTurn: async args => {
      turns.push(args); await b.result('turn/start', { threadId: args.threadId, providerThreadId: identities.get(args.threadId), clientRequestId: args.clientRequestId,
        options: f.context(args.threadId), input: args.input });
    } }, providerProcesses: { requireProviderProcess: () => proc }, skillRoots: [], assertProviderSupportsExecutionOptions() {}, suppressedThreadEventIds: new Set(),
    resolveRuntimeThreadEnvironment: args => ({ envVars: { BB_THREAD_ID: args.threadId } }), toProviderExecutionContext: args => ({ additionalDirectories: args.additionalDirectories ?? [], additionalWorkspaceWriteRoots: [], ...args.execOpts, envVars: args.envVars, instructions: args.instructions ?? args.execOpts.instructions }), requireProviderRequestPlan: ({ plan }) => plan, threadIdentityResultSchema: {}, threadCreationRequestTimeoutMs: 1000,
    recordProviderThreadIdentity: (_, thread, native) => identities.set(thread, native), schedulePreparedThreadRewindCleanup() {}, PREPARED_THREAD_REWIND_TTL_MS: 300000,
    setThreadRuntimeConfig() {}, updateSessionRestoreCapability() {}, emitResolvedProviderEnvironment() {}, markHostedProviderSessionIdle() {},
    forgetThreadRuntimeStateForProviderState: (_, thread) => { identities.delete(thread); proc.identity.threadIds.delete(thread); }, releaseIdleProviderProcess: async () => {},
  };
  const runtimeFunctions = ['releaseThreadOnBridgeBestEffort', 'abandonFailedSessionConstruction', 'sendStagedThreadDiscard'];
  if (runtimeSource.text.includes('function resolveSessionMcpServers('))
    runtimeFunctions.push('resolveSessionMcpServers', 'emitDroppedMcpServers');
  const target = new Function(...Object.keys(ports), js(runtimeFunctions.map(name => node(runtimeSource, name)).join('\n') +
    '\nconst target={' + node(runtimeSource, 'prepareThreadRewind') + ',' + node(runtimeSource, 'startThread') + '};') + ';return target;')(...Object.values(ports));
  try {
    const canonical = 'canonical', original = (await a.result('thread/start', f.start(canonical))).providerThreadId;
    const checkpoint = await f.input(a, canonical, original, 'A'); await f.input(a, canonical, original, 'B');
    const staged = await target.prepareThreadRewind({ threadId: canonical, leaseId: 'native-host', providerId: 'own', bridgeLaunch: {}, sourceProviderThreadId: original, retainThroughProviderCheckpoint: checkpoint, options: f.context(canonical) });
    assert.equal(f.state(original).messages.length, 4);
    const base = { threadId: canonical, providerId: 'own', bridgeLaunch: {}, options: f.context(canonical), input: [{ type: 'text', text: 'CORRECTED_LATER', mentions: [] }], clientRequestId: 'creq_2222222222' };
    historyReplaced = true;
    await assert.rejects(target.startThread({ ...base, fork: { sourceProviderThreadId: staged.providerThreadId } }), /after history replacement/);
    assert.equal(turns.length, 0); const count = f.events(original).filter(event => event.type === 'fork-committed').length;
    const later = await target.startThread({ ...base, fork: { sourceProviderThreadId: staged.providerThreadId } });
    assert.equal(f.events(original).filter(event => event.type === 'fork-committed').length, count, 'retry reconciles the already committed child');
    await until(() => b.output.some(message => message.params?.deltas?.some(delta => delta.kind === 'turn.boundary' && delta.providerCheckpointId)));
    assert.equal(f.state(later.providerThreadId).messages.some(message => message.parts[0].text.includes('CURRENT_canonical\n\nB')), false);
    loseStart = true;
    await assert.rejects(target.startThread({ ...base, input: [{ type: 'text', text: 'CORRECTED_FIRST', mentions: [] }], clientRequestId: 'creq_3333333333' }), /start reply lost/);
    const nativeAfterLoss = b.runtime.services.boundSession(canonical, f.cwd); assert.notEqual(nativeAfterLoss, later.providerThreadId);
    assert.equal(b.runtime.services.releasedSession(nativeAfterLoss), true, 'actual host fallback stop released the pending construction');
    const recovered = await target.startThread({ ...base, input: [{ type: 'text', text: 'CORRECTED_FIRST', mentions: [] }], clientRequestId: 'creq_3333333333' });
    assert.equal(recovered.providerThreadId, nativeAfterLoss);
    await until(() => !b.runtime.services.pendingStart(canonical, f.cwd));
    const next = await target.startThread({ ...base, input: [{ type: 'text', text: 'NEXT_FIRST', mentions: [] }], clientRequestId: 'creq_4444444444' }); assert.notEqual(next.providerThreadId, recovered.providerThreadId);
    for (const wire of wires.filter(wire => wire.method === 'thread/start')) {
      if (adapterSource.text.includes('additionalDirectories: [...additionalDirectories]'))
        assert.deepEqual(wire.params.options.providerOptions.additionalDirectories, []);
      assert.equal('clientRequestId' in wire.params, false); assert.equal('operationId' in wire.params, false); assert.equal('input' in wire.params, false);
    }
    const fallback = wires.find(wire => wire.method === 'thread/stop' && wire.params.providerThreadId === canonical);
    assert.equal(fallback.params.intent, 'release'); assert.equal(fallback.params.activeTurnId, null);
    assert.equal(f.events(original).filter(event => event.type === 'input' && event.text.endsWith('CORRECTED_FIRST')).length, 1);
  } finally { await f.close(); }
});

for (const winner of ['resume', 'fork']) test('M518 multiprocess resume versus cold fork, deterministic first claim: ' + winner, async () => {
  const f = fixture(), a = f.bridge('original'), workers = [];
  async function worker() {
    const child = fork(resolve('tests/provider/m518-bridge-worker.mjs'), [f.data], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; });
    await once(child, 'message'); let ordinal = 0, atClaim = false;
    child.on('message', value => { if (value.atClaim) atClaim = true; });
    const call = (payload, wire = false) => new Promise((resolve, reject) => {
      const id = ++ordinal, timeout = setTimeout(() => reject(Error('worker timeout: ' + stderr)), 15000);
      function receive(value) { const response = wire ? value.wire : value; if (response?.id !== id) return; clearTimeout(timeout); child.off('message', receive); resolve(response); }
      child.on('message', receive); child.send(wire ? { wire: { jsonrpc: '2.0', id, ...payload } } : { id, ...payload });
    });
    const w = { child, call, atClaim: () => atClaim }; workers.push(w); return w;
  }
  try {
    const source = (await a.result('thread/start', f.start('parent'))).providerThreadId, checkpoint = await f.input(a, 'parent', source, 'A');
    await f.stop(a, 'parent', source);
    const before = f.events(source).filter(event => event.type === 'resume' && event.id === source).length;
    const resume = await worker(), issuer = await worker();
    await resume.call({ method: 'skills/configure', params: { roots: [] } }, true);
    await issuer.call({ method: 'skills/configure', params: { roots: [{ id: 'other', path: f.root, skills: [] }] } }, true);
    const barrier = join(f.root, 'fork-release'), op = 'deterministic-' + winner, entity = JSON.parse(checkpoint)[3];
    const forkArgs = { fork: true, source, operation: op, entity, cwd: f.cwd, options: f.context('parent', { envVars: { BB_THREAD_ID: 'parent', M518_FORK_BARRIER: barrier } }) };
    // Both paths have resolved the same cold source before either can claim it.
    const resumed = resume.call({ method: 'thread/resume', params: { ...f.start('parent'), providerThreadId: source } }, true);
    const forked = issuer.call(forkArgs);
    await until(() => resume.atClaim() && issuer.atClaim());
    const ownership = a.runtime.services.ownership(), route = ownership.session(source), key = ownership.key(route.store, source);
    (winner === 'resume' ? resume : issuer).child.send({ go: true });
    await until(() => ownership.owner(key)?.phase === 'running');
    const owner = ownership.owner(key); assert.equal(classifyOwnedGroup(owner.pgid), 'live');
    (winner === 'resume' ? issuer : resume).child.send({ go: true });
    const refused = await (winner === 'resume' ? forked : resumed); assert.ok(refused.error, 'loser did not open a second source runtime');
    if (winner === 'resume') {
      assert.ok((await resumed).result); writeFileSync(barrier, 'release');
      const reconciled = await issuer.call(forkArgs); assert.equal(reconciled.result.phase, 'released', 'new explicit attempt routes to the warm winner');
      assert.equal(ownership.owner(key).pgid, owner.pgid);
    } else {
      writeFileSync(barrier, 'release'); assert.equal((await forked).result.phase, 'released');
      assert.equal(classifyOwnedGroup(owner.pgid), 'absent');
      const next = await resume.call({ method: 'thread/resume', params: { ...f.start('parent'), providerThreadId: source } }, true); assert.ok(next.result);
    }
    const delta = f.events(source).filter(event => event.type === 'resume' && event.id === source).length - before;
    assert.equal(delta, winner === 'resume' ? 1 : 2, 'second cold source exists only after positive issuer settlement');
    assert.equal(f.events(source).filter(event => event.type === 'fork-committed').length, 1);
  } finally {
    for (const w of workers) { w.child.send({ go: true }); const exit = once(w.child, 'exit'); await w.call({ close: true }); await exit; }
    await f.close();
  }
});
