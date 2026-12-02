// Native-shaped protocol fixture, not a model or evidence of native storage.
import { createInterface } from 'node:readline';
import { readFileSync, writeFileSync, renameSync, existsSync, appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
const file = process.env.ZCODE_SESSION_DB_PATH + '.fixture.json', journal = join(dirname(file), 'fixture.ndjson');
mkdirSync(dirname(file), { recursive: true });
const resident = new Set(), epoch = randomUUID();
let subscribed, subscription, sequence = 0;
const read = () => existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
function save(id, session) { const state = read(); state[id] = session; const temp = file + '.' + process.pid; writeFileSync(temp, JSON.stringify(state)); renameSync(temp, file); }
function event(type, fields = {}) { appendFileSync(journal, JSON.stringify({ type, pid: process.pid, ...fields }) + '\n'); }
const reply = (id, result) => process.stdout.write(JSON.stringify({ id, result }) + '\n');
const error = (id, message) => process.stdout.write(JSON.stringify({ id, error: { code: -32000, message } }) + '\n');
const settings = { model: { current: { providerId: 'account:zai-individual-coding-plan', modelId: 'GLM-5.3' }, available: [{ ref: { providerId: 'account:zai-individual-coding-plan', modelId: 'GLM-5.3' }, reasoning: { defaultLevel: 'max', levels: [{ value: 'max' }] } }] } };
function snapshot(id) {
  const session = read()[id]; if (!session) throw Error('session not found');
  return { logEpoch: epoch, revision: session.revision, rows: { window: session.rows.slice(-60), totalCount: session.rows.length, firstRowId: session.rows.slice(-60)[0]?.rowId ?? null },
    control: { phase: session.rows.length ? 'completedSuccess' : 'draft', activeWorks: [] }, pendingInteractions: [], backgroundWorks: [] };
}
function frame() {
  if (!subscribed) return;
  const value = { topic: 'conversation/' + subscribed, subscriptionId: subscription, fromSeq: sequence, toSeq: ++sequence, payload: { kind: 'snapshot', snapshot: snapshot(subscribed) } };
  process.stdout.write(JSON.stringify({ method: 'v4/conversation/frame', params: { wireVersion: 3, kind: 'complete', topic: value.topic, subscriptionId: subscription, logicalFrameId: randomUUID(), logicalFrameOrdinal: sequence, frame: value } }) + '\n');
}
createInterface({ input: process.stdin }).on('line', async line => {
  const message = JSON.parse(line), p = message.params ?? {};
  try {
    if (message.method === 'runtime/capabilities' || message.method === 'provider/updateAccountConfig') return reply(message.id, {});
    if (message.method === 'session/create') {
      const id = p.sessionId ?? 'sess_' + randomUUID(); if (read()[id]) throw Error('duplicate session identity');
      save(id, { rows: [], messages: [], facts: {}, revision: 1 }); resident.add(id); event('create', { id });
      return reply(message.id, { session: { sessionId: id }, settings });
    }
    if (message.method === 'session/resume') {
      if (!read()[p.sessionId]) throw Error('session not found'); resident.add(p.sessionId); event('resume', { id: p.sessionId, thread: process.env.BB_THREAD_ID, workspace: p.workspace, cwd: process.cwd() });
      return reply(message.id, { session: { sessionId: p.sessionId }, settings });
    }
    if (message.method === 'v4/conversation/subscribe') {
      subscribed = p.topic.slice('conversation/'.length); subscription = randomUUID(); resident.add(subscribed); frame(); return reply(message.id, { subscriptionId: subscription });
    }
    if (message.method === 'v4/conversation/rowsRange') {
      if (p.residency === 'resident-only' && !resident.has(p.sessionId)) throw Error('not resident');
      const session = read()[p.sessionId]; if (!session) throw Error('session not found');
      const rows = session.rows.filter(row => p.beforeRowId === undefined || row.rowId < p.beforeRowId), tail = rows.slice(-p.limit);
      return reply(message.id, { rows: tail, atRevision: session.revision, atLogEpoch: epoch, atSeq: sequence, hasMore: rows.length > tail.length });
    }
    if (message.method === 'session/messages') return reply(message.id, { messages: read()[p.sessionId].messages });
    if (message.method === 'session/close') { const closed = resident.delete(p.sessionId); event('close', { id: p.sessionId, closed }); return reply(message.id, { closed }); }
    if (message.method === 'v4/commands/query') return reply(message.id, { results: p.commands.map(key => ({ key, result: read()[key.sessionId]?.facts[key.commandId] ?? null })) });
    if (message.method === 'v4/command') {
      const session = read()[p.sessionId]; if (!session) throw Error('session not found');
      if (session.facts[p.commandId]) return reply(message.id, session.facts[p.commandId]);
      if (p.type === 'sendText') {
        const turn = 'msg_' + randomUUID(), entity = 'msg_' + randomUUID(), row = session.rows.length + 1;
        session.rows.push({ rowId: row, kind: 'turnHeader', turnId: turn, entityId: turn, sourceCommandId: p.commandId, state: 'completedSuccess' },
          { rowId: row + 1, kind: 'userInput', turnId: turn, entityId: turn, sourceCommandId: p.commandId, origin: 'realUser', text: p.payload.text },
          { rowId: row + 2, kind: 'assistantText', turnId: turn, entityId: entity, state: 'complete', actions: { canFork: true }, text: 'answer:' + p.payload.text });
        session.messages.push({ info: { id: turn, role: 'user' }, parts: [{ type: 'text', text: p.payload.text }] }, { info: { id: entity, role: 'assistant' }, parts: [{ type: 'text', text: 'answer:' + p.payload.text }] });
        session.revision++; const ack = { status: 'accepted', result: { type: 'inputAccepted', delivery: 'startNow', inputId: p.commandId } }; session.facts[p.commandId] = ack; save(p.sessionId, session);
        event('input', { id: p.sessionId, command: p.commandId, text: p.payload.text }); reply(message.id, ack); frame(); return;
      }
      if (p.type === 'forkAssistant') {
        const target = session.rows.find(row => row.kind === 'assistantText' && row.rowId === p.payload.target.rowId && row.entityId === p.payload.target.entityId);
        if (!target || p.baseRevision !== session.revision || p.baseLogEpoch !== epoch) return reply(message.id, { status: 'rejected' });
        const id = 'sess_' + randomUUID(), boundary = session.messages.findIndex(message => message.info.id === target.entityId);
        const rows = structuredClone(session.rows.filter(row => row.rowId <= target.rowId)).map(row => ({ ...row, entityId: row.entityId + ':' + id, turnId: row.turnId + ':' + id }));
        const messages = structuredClone(session.messages.slice(0, boundary + 1)).map(message => ({ ...message, info: { ...message.info, id: message.info.id + ':' + id } }));
        save(id, { rows, messages, facts: {}, revision: 1 }); resident.add(id);
        const ack = { status: 'accepted', result: { type: 'forkAssistant', sessionId: id } }; session.facts[p.commandId] = ack; save(p.sessionId, session);
        event('fork-committed', { source: p.sessionId, id, command: p.commandId, target: target.entityId });
        const barrier = process.env.M518_FORK_BARRIER;
        while (barrier && !existsSync(barrier)) await delay(5);
        return reply(message.id, ack);
      }
    }
    throw Error('unsupported method ' + message.method);
  } catch (failure) { error(message.id, String(failure)); }
});
