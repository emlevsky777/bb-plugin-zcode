import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import ts from 'typescript';
import { z } from 'zod';
const base = '/Applications/bb.app/Contents/Resources/app.asar.unpacked/node_modules/bb-app/';
const server = JSON.parse(readFileSync(base + 'server/dist/start-server.js.map', 'utf8'));
const host = JSON.parse(readFileSync(base + 'host-daemon/dist/start-host-daemon.js.map', 'utf8'));
function file(map, suffix) {
  const index = map.sources.findIndex(path => path.endsWith(suffix)); assert.ok(index >= 0, suffix);
  return ts.createSourceFile(suffix, map.sourcesContent[index], ts.ScriptTarget.Latest, true);
}
function named(source, name) {
  let result; function visit(node) { if (node.name?.getText(source) === name) result = node; ts.forEachChild(node, visit); }
  visit(source); assert.ok(result, name); return result.getText(source);
}
const js = source => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
function functions(source, names, ports) {
  return new Function(...Object.keys(ports), js(names.map(name => named(source, name).replace(/^export /u, '')).join('\n')) + ';return {' + names.join(',') + '};')(...Object.values(ports));
}
test('M518 actual BB prepare loses identity after commit: fallback stop is staging-scoped with no discard timer', async () => {
  const source = file(host, 'agent-runtime/src/runtime.ts'), calls = [], stagedThreadRewinds = new Map(); let timers = 0;
  const proc = { child: {}, identity: {}, adapter: { capabilities: { supportsFork: true }, buildCommandPlan: command => ({ kind: 'request', ...command }) } };
  const ports = { hasChildProcessExited: () => false, threadIdentityRegistry: { getProviderThreadId: () => undefined, registerThreadProvider() {}, forgetThread() {} },
    sendCommand: async ({ message }) => { calls.push(message); if (message.type === 'thread/fork') throw Error('lost reply after controlled native commit'); return {}; },
    ignoredJsonRpcResultSchema: {}, FAILED_CONSTRUCTION_RELEASE_TIMEOUT_MS: 1, options: { workspacePath: '/fixture', onStderr() {} }, stagedThreadRewinds,
    runThreadOperation: ({ work }) => Promise.resolve().then(work), resolveProviderProcessKey: () => 'bridge-B', runtime: { ensureProvider: async () => {} }, providerProcesses: { requireProviderProcess: () => proc }, skillRoots: [], assertProviderSupportsExecutionOptions() {}, suppressedThreadEventIds: new Set(),
    resolveRuntimeThreadEnvironment: args => ({ envVars: { BB_THREAD_ID: args.threadId } }), toProviderExecutionContext: args => ({ ...args.execOpts, envVars: args.envVars }), requireProviderRequestPlan: ({ plan }) => plan, threadIdentityResultSchema: {}, threadCreationRequestTimeoutMs: 1, recordProviderThreadIdentity() {}, schedulePreparedThreadRewindCleanup() { timers++; }, PREPARED_THREAD_REWIND_TTL_MS: 300000, sendStagedThreadDiscard: async () => { throw Error('discard was not scheduled'); } };
  const mcpResolver = source.text.includes('function resolveSessionMcpServers(') ? named(source, 'resolveSessionMcpServers') : '';
  const target = new Function(...Object.keys(ports), js(mcpResolver + '\n' + named(source, 'releaseThreadOnBridgeBestEffort') + '\nconst target={' + named(source, 'prepareThreadRewind') + '};') + ';return target;')(...Object.values(ports));
  await assert.rejects(target.prepareThreadRewind({ threadId: 'canonical', leaseId: 'lease', providerId: 'own', bridgeLaunch: {}, sourceProviderThreadId: 'native-source', retainThroughProviderCheckpoint: 'checkpoint', options: {} }), /lost reply/);
  assert.equal(calls[0].threadId, 'canonical:rewind:lease'); assert.equal(calls[0].options.envVars.BB_THREAD_ID, 'canonical');
  assert.equal(calls[1].type, 'thread/stop'); assert.equal(calls[1].threadId, 'canonical:rewind:lease'); assert.equal(calls[1].providerThreadId, 'canonical:rewind:lease');
  assert.equal(timers, 0); assert.equal(stagedThreadRewinds.size, 0);
});

test('M518 BB cold idle side-chat defers the exact seed, retries only before acceptance, and never invents old anchors', () => {
  const source = file(server, 'services/threads/deferred-first-turn-context.ts');
  const seed = { type: 'text', text: 'ANCHOR_SEED', visibility: 'agent-only' }, user = { type: 'text', text: 'VISIBLE_FIRST' };
  let request = { source: 'spawn', request: { method: 'thread/start' }, initiator: 'agent', senderThreadId: 'source', target: { kind: 'thread-start' }, input: [seed] }, started = null, status = 'idle';
  const api = functions(source, ['getLeadingAgentOnlyInput', 'resolveDeferredFirstTurnContext', 'prependDeferredFirstTurnContext', 'requireDeferredFirstTurnContextCurrent'], {
    getLastStoredTurnRequestEvent: () => ({ type: 'client/turn/requested', sequence: 17 }), parseStoredTurnRequestEvent: () => request,
    findStoredEventRow: () => started, getThread: () => ({ status }), ApiError: Error,
  });
  const coldContext = api.resolveDeferredFirstTurnContext({}, 'idle-child'); assert.equal(coldContext.requestSequence, 17);
  assert.deepEqual(api.prependDeferredFirstTurnContext({ input: [user] }, coldContext).input, [seed, user]);
  api.requireDeferredFirstTurnContextCurrent({}, { requestSequence: 17, threadId: 'idle-child' });
  request = { ...request, source: 'tell', request: { method: 'turn/start' }, target: { kind: 'new-turn' }, input: [seed, user] }; status = 'error';
  assert.deepEqual(api.resolveDeferredFirstTurnContext({}, 'idle-child').input, [seed], 'undelivered first send may retry its seed');
  started = { sequence: 18 }; assert.equal(api.resolveDeferredFirstTurnContext({}, 'idle-child'), null);
  assert.deepEqual(api.prependDeferredFirstTurnContext({ input: [user] }, null).input, [user]);
  assert.throws(() => api.requireDeferredFirstTurnContextCurrent({}, { requestSequence: 17, threadId: 'idle-child' }));
  const edit = file(server, 'services/threads/thread-edit-message.ts');
  const anchors = functions(edit, ['resolveTurnProviderCheckpointId'], { CODEX_NATIVE_TURN_ID_PATTERN: /^codex-native$/ });
  assert.equal(anchors.resolveTurnProviderCheckpointId({ providerId: 'own-zcode', turnId: 'old-native', providerCheckpointId: null }), null);
  assert.equal(anchors.resolveTurnProviderCheckpointId({ providerId: 'own-zcode', turnId: 'inherited', providerCheckpointId: undefined }), null);
  assert.equal(anchors.resolveTurnProviderCheckpointId({ providerId: 'own-zcode', turnId: 'new', providerCheckpointId: 'durable' }), 'durable');
});

test('M518 actual builtin side chat: idle agent seed, specific tip retry and hourly empty-fork sweep with controlled time', async () => {
  const text = readFileSync(base + 'server/dist/builtin-plugins/side-chat/dist/server.js', 'utf8');
  const source = ts.createSourceFile('side-chat.js', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const sdkImport = source.statements.find(node => ts.isImportDeclaration(node) && node.moduleSpecifier.text === '@get-bb/plugin-sdk');
  const zodImport = source.statements.find(node => ts.isImportDeclaration(node) && node.moduleSpecifier.text === 'zod');
  const exported = source.statements.find(ts.isExportDeclaration);
  const pluginName = exported.exportClause.elements.find(node => node.name.text === 'default').propertyName.text;
  const importName = (node, name) => node.importClause.namedBindings.elements.find(item => (item.propertyName ?? item.name).text === name).name.text;
  const objectDefine = source.statements.find(node => node.getText(source).includes('=Object.defineProperty'));
  const code = text.slice(objectDefine.getStart(source), exported.getStart(source))
    .replace(sdkImport.getText(source), '').replace(zodImport.getText(source), '');
  class BbHttpError extends Error {
    constructor(code) { super(code); this.code = code; }
  }
  const plugin = new Function(importName(sdkImport, 'defineRpcContract'), importName(sdkImport, 'experimental_BbHttpError'),
    importName(zodImport, 'z'), code + ';return ' + pluginName + ';')(value => value, BbHttpError, z);
  const db = new DatabaseSync(':memory:'), kv = new Map(), forks = [], archives = [], handlers = {}, scheduled = [], clock = { now: 1000000000 };
  const threads = [
    { id: 'old-empty', createdAt: clock.now - 86400001 }, { id: 'cold-idle', createdAt: clock.now },
    { id: 'with-user', createdAt: clock.now - 86400001 }, { id: 'queued', createdAt: clock.now - 86400001 },
  ].map(thread => ({ ...thread, originKind: 'fork', originPluginId: 'side-chat', visibility: 'hidden', archivedAt: null }));
  let failure = new BbHttpError('fork_source_session_unavailable');
  await plugin({ pluginId: 'side-chat', storage: { database: () => db, migrate: (_, scripts) => scripts.forEach(sql => db.exec(sql)), kv: { list: async prefix => [...kv.keys()].filter(key => key.startsWith(prefix)), delete: async key => kv.delete(key), set: async (key, value) => kv.set(key, value) } },
    events: { on() {} }, rpc: { register: (_, value) => Object.assign(handlers, value) }, background: { schedule: (name, cron, callback) => scheduled.push({ name, cron, callback }) }, log: { warn() {}, info() {} },
    sdk: { threads: {
      fork: async request => { forks.push(request); if (failure) { const error = failure; failure = null; throw error; } return { id: 'side-created', createdAt: clock.now }; },
      list: async ({ offset }) => offset ? [] : threads.filter(thread => thread.archivedAt === null), get: async ({ threadId }) => threads.find(thread => thread.id === threadId),
      timeline: async ({ threadId }) => ({ rows: threadId === 'with-user' ? [{ kind: 'conversation', role: 'user' }] : [] }), queuedMessages: { list: async ({ threadId }) => threadId === 'queued' ? [{}] : [] },
      archive: async ({ threadId }) => { archives.push(threadId); threads.find(thread => thread.id === threadId).archivedAt = clock.now; },
    } } });
  const created = await handlers.createSideChat({ sourceThreadId: 'source', sourceSeqEnd: 8, anchorText: ' exact anchor ' });
  assert.equal(created.threadId, 'side-created'); assert.equal(forks.length, 2); assert.equal(forks[0].sourceSeqEnd, 8); assert.equal('sourceSeqEnd' in forks[1], false);
  assert.equal(forks[1].visibility, 'hidden'); assert.equal(forks[1].lifecycleOwnerThreadId, 'source'); assert.equal(forks[1].agentContextSeed[0].visibility, 'agent-only'); assert.ok(forks[1].agentContextSeed[0].text.endsWith('exact anchor'));
  failure = new BbHttpError('unknown_native_commit'); await assert.rejects(handlers.createSideChat({ sourceThreadId: 'source', sourceSeqEnd: 8, anchorText: '' })); assert.equal(forks.length, 3, 'unknown commit never triggers the builtin tip retry');
  assert.equal(scheduled.length, 1); assert.equal(scheduled[0].cron, '13 * * * *');
  const now = Date.now; Date.now = () => clock.now;
  try {
    await scheduled[0].callback(); assert.deepEqual(archives, ['old-empty']);
    clock.now += 86400002; await scheduled[0].callback(); assert.deepEqual(archives, ['old-empty', 'cold-idle']);
  } finally { Date.now = now; db.close(); }
});
