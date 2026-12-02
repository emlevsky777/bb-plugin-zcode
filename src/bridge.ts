import { randomUUID, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createBridgeIo, createBridgeLineHandler, runBridgeRequest,
  bridgeRequestEnvelopeSchema, initializeParamsSchema, modelListParamsSchema,
  threadStartParamsSchema, threadResumeParamsSchema, threadStopParamsSchema,
  threadForkParamsSchema,
  turnStartParamsSchema, turnSteerParamsSchema, threadDiscardParamsSchema, PROVIDER_BRIDGE_PROTOCOL_VERSION,
  providerRecoveryNotificationSchema, threadDeltaSchema, skillsConfigureParamsSchema } from '@get-bb/plugin-sdk/provider-bridge';
import { NativeProcess, MissingExecutableError } from './process.ts';
import type { Launch } from './process.ts';
import { FrameDecoder } from './framing.ts';
import { ConversationState } from './state.ts';
import { SessionLifecycle } from './lifecycle.ts';
import { CommandCorrelation } from './correlation.ts';
import { ReadOnlyAuth, authRecovery, nativeAccount, AuthError, authMode, UnsupportedPlanError } from './auth.ts';
import { signInHint } from './applications.ts';
import type { AuthMode, AccountPlan } from './auth.ts';
import { record, string } from './errors.ts';
import { NativeRequestTimeout } from './process.ts';
import type { Frame, Snapshot } from './native.ts';
import type { Row } from './native.ts';
import { executionOptions } from './options.ts';
import { retainedRows, retentionDifference } from './retention.ts';
import { InteractionArbiter } from './interactions.ts';
import { nativeQuestion, nativeAnswer, questionTurn } from './questions.ts';
import { inspectExecution } from './execution.ts';
import { convertAttachments, createAttachmentRefs, requireImageCapability } from './attachments.ts';
import { convertMentions, selectedMentions, resolveMentionTarget, compactSelection } from './mentions.ts';
import { CompactionProjection } from './compaction.ts';
import { ContextUsageProjection } from './context-usage.ts';
import { createDiagnosticReporter } from './messages.ts';
import { SessionKnowledge } from './session-knowledge.ts';
import { ProjectTokenError } from './project-token.ts';
import { bbOnlySkills, skillsBlock } from './bb-skills.ts';
import { serviceError, invalidatesEntitlement } from './service-errors.ts';
import type { SkillRoot, BbSkill } from './bb-skills.ts';
import type { DynamicTool } from '@get-bb/plugin-sdk/provider-bridge';
import { BbToolEndpoint } from './bb-tools.ts';
import { readNativeMcp } from './mcp-config.ts';
import { forkOwnedSession } from './conversation-fork.ts';
import { requestConversationFork } from './conversation-fork.ts';
import { realpathSync } from 'node:fs';

export const runtimePreferences = { nativeSearchEnhancementsEnabled: true, memoryEnabled: true,
  askUserQuestionAutoResolutionEnabled: false, modelContextBudgetStrategy: 'preflight-v1' };
export const bridgeCapabilities = { grammarVersions: [3, 3] as [number, number], sessionRestore: true,
  fork: 'checkpoint' as const, skills: { configure: true }, approvalEnforcedBy: 'provider' as const,
  threadArchive: false, threadRename: false, threadGoalClear: false, steerMode: 'inject' as const };
export interface RuntimeSetup { launch: Launch; auth: ReadOnlyAuth; refreshAuth?: (child: NativeProcess) => Promise<void>; configure: (child: NativeProcess) => Promise<void>; bindSession?: ((id: string) => void) | undefined; markCreatePending?: (() => void) | undefined; clearRejectedCreate?: (() => void) | undefined; readySession?: ((child: NativeProcess, id: string, knowledge: SessionKnowledge) => Promise<void>) | undefined }
export interface BridgeServices {
  ownership?: () => import('./session-ownership.ts').SessionOwnership;
  prepareIssuer?: (execution: ReturnType<typeof executionOptions>, source: string) => Promise<RuntimeSetup>;
  prepareFork?: (cwd: string, execution: ReturnType<typeof executionOptions>, identity: { threadId: string; canonical: string; providerThreadId: string; operation: string }) => Promise<RuntimeSetup>;
  boundSession?: (threadId: string, cwd: string) => string | undefined;
  releasedSession?: (id: string) => boolean;
  pendingStart?: (threadId: string, cwd: string) => boolean;
  prepareStart?: (cwd: string, execution: ReturnType<typeof executionOptions>, threadId: string) => Promise<RuntimeSetup>;
  memoryEnabled?: () => boolean | undefined;
  compatibility?: () => { message: string | null };
  compatibilityWarning?: () => string | null;
  pluginUpdateWarning?: (candidate: unknown) => string | null;
  claimDiagnostic?: (threadId: string, code: string) => boolean;
  startGuidance?: () => string | null;
  observe?: (value: Record<string, unknown>) => void;
  prepare: (cwd: string, execution?: ReturnType<typeof executionOptions>, identity?: { threadId: string; providerThreadId?: string }) => Promise<RuntimeSetup>;
  health: (mode?: AuthMode, plan?: AccountPlan) => Promise<unknown>;
  invalidateCatalogue?: () => void;
  installation: () => Promise<unknown>;
  usage?: () => Promise<unknown>;
  catalogue?: (cwd?: string, mode?: AuthMode) => Promise<unknown>;
  models: (cwd?: string, mode?: AuthMode, plan?: AccountPlan) => Promise<unknown>;
  validateSelection: (model: string, reasoning: string, mode?: AuthMode, plan?: AccountPlan) => Promise<void | { model: string; reasoning: string }>;
}
export interface RuntimeSetup {
  start?: ((create: (launch: Launch) => NativeProcess) => Promise<NativeProcess>) | undefined;
  validateSnapshot?: ((snapshot: unknown) => { model: string; isDefault: boolean; defaultReasoningEffort: string; supportedReasoningEfforts: { reasoningEffort: string }[] }[]) | undefined;
  transientFallback?: () => boolean;
}
export interface RuntimeSetup { warnings?: readonly string[] | undefined; beforeInput?: (() => Promise<void>) | undefined }
export interface RuntimeSetup { mentionCatalogue?: ((side: 'skills' | 'commands') => Promise<unknown>) | undefined; backgroundTaskStore?: string | undefined }
export interface RuntimeSetup { knowledgeStore?: string | undefined }
export interface RuntimeSetup { createSessionId?: string | undefined; forkHistory?: boolean | undefined;
  resumeSessionId?: string | undefined; recoverCreate?: boolean | undefined;
  resolveStartInput?: ((child: NativeProcess, id: string, knowledge: SessionKnowledge) => Promise<boolean>) | undefined;
  inputAccepted?: ((id: string) => void) | undefined }
type Session = { threadId: string; id: string; cwd: string; model: string; reasoning: string; generation: number; child: NativeProcess;
  auth: ReadOnlyAuth; refreshAuth: RuntimeSetup['refreshAuth']; beforeInput: RuntimeSetup['beforeInput']; state: ConversationState; decoder: FrameDecoder; lifecycle: SessionLifecycle | null;
  correlation: CommandCorrelation; detached: boolean; closing: boolean; subscription: string | null; options: string;
  construction: Record<string, unknown>; memoryEnabled: boolean; instructionMode: string; timers: Map<string, ReturnType<typeof setTimeout>>;
  interactions: InteractionArbiter; questions: Map<string, { rpcId: string | number; bbId: string; question: ReturnType<typeof nativeQuestion>; sent: boolean }>;
  steerRequests: Set<string>;
  compactions: CompactionProjection;
  contextUsage: ContextUsageProjection;
  mentionCatalogue: RuntimeSetup['mentionCatalogue'];
  backgroundTaskStore: RuntimeSetup['backgroundTaskStore'];
  knowledgeStore: RuntimeSetup['knowledgeStore'];
  knowledge: SessionKnowledge;
  skillRoots: SkillRoot[];
  bbSkills: BbSkill[];
  mentionCatalogues: Map<string, Promise<unknown>>;
  bbTools?: BbToolEndpoint;
  ownTurns: Set<string>;
  forkHistory: boolean;
  inputAccepted: RuntimeSetup['inputAccepted'];
  resolveStartInput: RuntimeSetup['resolveStartInput'];
  pendingNativeId: string | undefined;
  stopping?: Promise<void> };

export function createZCodeBridge(services: BridgeServices, write: (message: unknown) => void) {
  const capabilities = { ...bridgeCapabilities, fork: services.ownership && services.prepareFork && services.prepareStart ? bridgeCapabilities.fork : 'none' as const };
  function currentExecution(options: unknown, instructionMode: string, disallowed: unknown) {
    const execution = executionOptions(options, instructionMode, disallowed);
    execution.memoryEnabled = services.memoryEnabled?.() ?? execution.memoryEnabled;
    execution.signature = JSON.stringify([Object.entries(execution.envVars).sort(), execution.toolDenylist, execution.memoryEnabled]);
    return execution;
  }
  const io = createBridgeIo({ write: line => write(JSON.parse(line)) });
  const compatibilityMessage = () => services.compatibilityWarning
    ? services.compatibilityWarning() : services.compatibility?.().message;
  const pluginUpdateMessage = (params: unknown) => services.pluginUpdateWarning?.(
    (params as { options?: { providerOptions?: { pluginUpdateCandidate?: unknown } } } | null)?.options?.providerOptions?.pluginUpdateCandidate);
  const sessions = new Map<string, Session>();
  const rejectedEntitlements = new WeakMap<Session, string>();
  let skillRoots: SkillRoot[] = [];
  const operations = new Map<string, Promise<void>>();
  let generation = 0;
  let pluginId = 'zcode';
  let closing: Promise<void> | undefined;
  const createdIdentities = new Map<string, string>();
  const questionResponses = new Map<string, Session>();
  const forkTasks = new Map<string, Promise<unknown>>();
  type Stage = { canonical: string; operation: string; source: string; entity: string; cwd: string;
    execution: ReturnType<typeof executionOptions>; cleanupRequested: boolean; discarded?: boolean };
  let ownershipListening: Promise<void> | undefined;
  function listenOwnership(): Promise<void> {
    if (!services.ownership) return Promise.resolve();
    return ownershipListening ??= services.ownership().listen(async (key, value) => {
      const request = record(value);
      if (request.type !== 'fork' && request.type !== 'release') throw Error('Unsupported ownership operation');
      const source = string(request.source), s = [...sessions.values()].find(s => s.id === source && !s.detached);
      const ownership = services.ownership!(), route = ownership.session(source);
      if (!s || !route || ownership.key(route.store, source) !== key) throw Error('Source owner is settling; reconcile before retry');
      if (request.type === 'release') { await stop(s, 'release'); return { released: true }; }
      if (s.closing) throw Error('Source owner is settling; reconcile before retry');
      services.observe?.({ event: 'fork-owner-route', source, operation: request.id, bridgePid: process.pid, pid: s.child.child.pid });
      const previous = operations.get(s.threadId) ?? Promise.resolve();
      const task = previous.catch(() => {}).then(async () => forkOwnedSession(ownership, s.child, source, route, string(request.id), string(request.entity)));
      const next = task.then(() => {}, () => {}); operations.set(s.threadId, next);
      try { return await task; }
      finally { if (operations.get(s.threadId) === next) operations.delete(s.threadId); }
    });
  }
  const send = (method: string, params: unknown) => io.send({ jsonrpc: '2.0', method, params });
  function current(s: Session, g: number): boolean { return !s.detached && s.generation === g && sessions.get(s.threadId) === s; }
  async function resolveFirstInput(s: Session): Promise<boolean> {
    if (!s.resolveStartInput) return false;
    const before = s.knowledge.firstInput;
    const accepted = await s.resolveStartInput(s.child, s.id, s.knowledge);
    if (before.id && s.knowledge.firstInput.phase === 'unsent') {
      s.correlation.authoritative(before.id, s.generation, 'rejected');
      const timer = s.timers.get(before.id); if (timer) clearTimeout(timer);
      s.timers.delete(before.id);
      if (!s.knowledge.started) { s.skillRoots = structuredClone(skillRoots); s.bbSkills = []; }
    }
    return accepted;
  }
  const reportDiagnostic = createDiagnosticReporter(value => services.observe?.(value), (threadId, summary) => {
    send('thread/delta', { threadId, deltas: [{ kind: 'provider.warning', category: 'general',
      summary }] });
  }, services.claimDiagnostic);
  const warning = (threadId: string) => (diagnostic: { code: string }) => reportDiagnostic(threadId, diagnostic.code);
  function project(s: Session, payload?: Frame['payload']): void {
    const snapshot = s.state.snapshot;
    if (!snapshot || !s.lifecycle) return;
    const failure = serviceError(record(snapshot.control ?? {}).lastError);
    if (failure && invalidatesEntitlement(record(snapshot.control ?? {}).lastError)) {
      const key = JSON.stringify([snapshot.rows.window.filter(r => r.kind === 'turnHeader').at(-1)?.turnId, failure.errorInfo]);
      if (rejectedEntitlements.get(s) !== key) { rejectedEntitlements.set(s, key); services.invalidateCatalogue?.(); }
    }
    s.knowledge.observe(snapshot);
    const execution = inspectExecution(snapshot, warning(s.threadId));
    s.child.activity(!execution.known ? 'unknown' : execution.active || execution.waiting ? 'active' : 'idle');
    for (const row of snapshot.rows.window) if (row.kind === 'turnHeader' && typeof row.sourceCommandId === 'string' && typeof row.turnId === 'string') {
      if (s.correlation.authoritative(row.sourceCommandId, s.generation, 'inputAccepted', row.turnId)) {
        s.ownTurns.add(row.turnId); s.inputAccepted?.(s.id);
      }
    }
    // Native compact has its own turnHeader. Its visible turn is owned by the
    // compact projection, including queued operations; do not open it twice.
    const compactTurns = new Set(snapshot.rows.window.filter(r => r.kind === 'turnHeader' && s.compactions.owns(r.sourceCommandId)).map(r => r.turnId));
    const ordinarySnapshot = compactTurns.size ? { ...snapshot, rows: { ...snapshot.rows,
      window: snapshot.rows.window.filter(r => !compactTurns.has(r.turnId)) } } : snapshot;
    const decorated = s.bbTools ? { ...ordinarySnapshot, rows: { ...ordinarySnapshot.rows,
      window: ordinarySnapshot.rows.window.map(row => {
        if (row.kind !== 'toolCall') return row;
        const output = row.output && typeof row.output === 'object' && !Array.isArray(row.output) ? record(row.output) : {};
        const display = row.display && typeof row.display === 'object' && !Array.isArray(row.display) ? record(row.display) :
          output.display && typeof output.display === 'object' && !Array.isArray(output.display) ? record(output.display) : {};
        const name = display.serverName === s.bbTools!.name ? display.toolName :
          typeof row.toolName === 'string' && row.toolName.startsWith(`mcp__${s.bbTools!.name}__`) ? row.toolName.slice(`mcp__${s.bbTools!.name}__`.length) : undefined;
        const tool = typeof name === 'string' ? s.bbTools!.tools.get(name) : undefined;
        return tool ? { ...row, bbToolName: tool.name, bbToolPresentation: tool.presentation } : row;
      }) } } : ordinarySnapshot;
    s.lifecycle.project(decorated, s.generation, s.id, s.correlation);
    s.compactions.project(snapshot);
    s.contextUsage.project(snapshot, payload);
    for (const [id, timer] of s.timers) if (!['pending', 'unknown'].includes(s.correlation.status(id) ?? '')) {
      clearTimeout(timer); s.timers.delete(id);
    }
    flushQuestions(s);
  }
  function flushQuestions(s: Session): void {
    if (!s.state.snapshot || !s.lifecycle || s.closing) return;
    for (const [requestId, pending] of s.questions) {
      if (pending.sent) continue;
      const turnId = questionTurn(s.state.snapshot, pending.question);
      if (turnId === null) continue;
      pending.sent = true;
      questionResponses.set(pending.bbId, s);
      io.send({ jsonrpc: '2.0', id: pending.bbId, method: 'interaction/request', params: {
        threadId: s.threadId, providerThreadId: s.id, turnId, providerNativeIds: true, payload: pending.question.payload } });
      services.observe?.({ event: 'question-requested', threadId: s.threadId, sessionId: s.id,
        requestId, bbId: pending.bbId, generation: s.generation, businessTurnId: pending.question.turnId,
        providerTurnId: turnId, toolCallId: pending.question.toolCallId });
    }
  }
  function closePending(s: Session): void {
    for (const timer of s.timers.values()) clearTimeout(timer);
    s.timers.clear();
    for (const p of s.correlation.unresolved(s.generation)) {
      services.observe?.({ event: 'pending-closed', threadId: s.threadId, commandId: p.commandId, outcome: 'unknown' });
      send('error', { threadId: s.threadId, providerThreadId: s.id,
        message: 'Native input outcome unknown; reconcile before retry' });
      s.correlation.abandon(p.commandId, s.generation);
    }
  }
  function cancelQuestions(s: Session): void {
    for (const [id, pending] of s.questions) {
      s.interactions.cancel(id, s.generation);
      questionResponses.delete(pending.bbId);
      if (!s.detached) {
        try { s.child.write({ jsonrpc: '2.0', id: pending.rpcId, result: { action: 'cancel' } }); }
        catch { services.observe?.({ event: 'question-cancel-dispatch-unavailable', threadId: s.threadId,
          sessionId: s.id, requestId: id, generation: s.generation }); }
      }
      services.observe?.({ event: 'question-cancelled', threadId: s.threadId, sessionId: s.id, requestId: id, generation: s.generation });
    }
    s.questions.clear();
  }
  function authFailed(s: Session): void {
    send('provider/recovery', providerRecoveryNotificationSchema.parse({ threadId: s.threadId,
      kind: 'authRequired', message: signInHint(), retryable: false }));
    send('thread/delta', { threadId: s.threadId, deltas: [threadDeltaSchema.parse({ kind: 'provider.error',
      category: 'unauthorized', message: signInHint() })] });
  }
  function nativeMessage(s: Session, m: Record<string, unknown>, g: number): void {
    if (!current(s, g) || s.closing) return;
    if (m.method === 'session/requestRuntimePreferences') {
      const preferences = { ...runtimePreferences, memoryEnabled: s.memoryEnabled };
      services.observe?.({ event: 'runtime-preferences', threadId: s.threadId, sessionId: s.id, generation: g, ...preferences });
      s.child.write({ jsonrpc: '2.0', id: m.id, result: preferences });
    } else if (m.method === 'interaction/requestProviderRuntimeHeaders') {
      const params = record(m.params);
      services.observe?.({ event: 'runtime-headers-request', sessionId: s.id, requestId: params.requestId,
        generation: g, readsBefore: s.auth.reads, source: s.auth.source(), route: s.auth.account().route, accountPlan: s.auth.accountPlan(), providerId: s.auth.account().id, model: record(params.modelSelection).modelId });
      let headersApplied = false;
      void (async () => { try {
        const models = record(await services.models(s.cwd, s.auth.source(), s.auth.accountPlan())).models;
        const available = Array.isArray(models) ? models.map(m => string(record(m).model)) : [];
        if (!current(s, g) || s.closing) return;
        const result = await s.auth.runtimeHeaders(m.params, s.id, s.cwd, s.model, s.reasoning, available);
        if (!current(s, g) || s.closing) return;
        s.child.write({ jsonrpc: '2.0', id: m.id, result }); headersApplied = true; }
      catch (e) {
        if (e instanceof AuthError || e instanceof ProjectTokenError && ['project_token_login_failed', 'project_token_scope_invalidated'].includes(e.code)) services.invalidateCatalogue?.();
        if (!current(s, g) || s.closing) return;
        const missingLogin = (e instanceof AuthError && e.kind === 'unauthenticated') || (e instanceof ProjectTokenError && e.code === 'project_token_login_failed');
        s.child.write({ jsonrpc: '2.0', id: m.id, result: { headersApplied: false,
          errorMessage: missingLogin ? signInHint() : e instanceof UnsupportedPlanError ? e.message : e instanceof ProjectTokenError ? e.code : 'Unsupported or invalid native auth input' } });
        if (missingLogin) authFailed(s);
        else send('thread/delta', { threadId: s.threadId, deltas: [threadDeltaSchema.parse({ kind: 'provider.error',
          category: e instanceof UnsupportedPlanError ? 'bad-request' : 'unknown', message: e instanceof UnsupportedPlanError ? e.message : e instanceof ProjectTokenError ? e.code : 'Unsupported or invalid native auth input; inspect configuration' })] });
      }
      services.observe?.({ event: 'runtime-headers-result', sessionId: s.id, requestId: params.requestId,
        generation: g, readsAfter: s.auth.reads, source: s.auth.source(), route: s.auth.account().route, accountPlan: s.auth.accountPlan(), providerId: s.auth.account().id, headersApplied });
      })();
    } else if (m.method === 'v4/conversation/frame') {
      const f = s.decoder.ingest(m.params);
      if (!f || f.topic !== `conversation/${s.id}`) return;
      if (!s.subscription) { s.subscription = f.subscriptionId; s.state.attach(g, s.id, f.subscriptionId); }
      if (s.state.ingest(f, g) === 'applied') {
        const snapshot = s.state.snapshot!;
        services.observe?.({ event: 'native-state', sessionId: s.id, generation: g,
          threadId: s.threadId, pid: s.child.child.pid, nativePid: s.child.nativePid, config: snapshot.config, control: snapshot.control,
          contextWindow: (snapshot.usage as { contextWindow?: unknown } | null)?.contextWindow,
          rows: snapshot.rows.window.map(r => ({ rowId: r.rowId, kind: r.kind, turnId: r.turnId,
            sourceCommandId: r.sourceCommandId, state: r.state, toolName: r.toolName, status: r.status,
            ...(r.kind === 'timelineMarker' ? { marker: r.marker } : {}),
            toolCallId: r.toolCallId, workId: r.workId, backgrounded: r.backgrounded,
            ...(r.kind === 'subagent' ? { parentToolCallId: r.parentToolCallId, childSessionId: r.childSessionId,
              subagentType: r.subagentType, summaryText: r.summaryText } : {}),
            ...(r.kind === 'userInput' ? { guided: r.guided, origin: r.origin } : {}),
            ...(r.kind === 'hookInvocation' ? { hookEventName: r.hookEventName, hookCount: r.hookCount,
              executions: Array.isArray(r.executions) ? r.executions.map(value => {
                const e = record(value); return { didExecute:e.didExecute,state:e.state,outcome:e.outcome,sourceKind:e.sourceKind,pluginName:e.pluginName };
              }) : undefined } : {}),
            ...(r.kind === 'userInput' && Array.isArray(r.attachments) ? { attachments: r.attachments.map(a => {
              const meta = record(a); return { filenameSha256: typeof meta.fileName === 'string' ? createHash('sha256').update(meta.fileName).digest('hex') : null,
                mime: meta.mime, bytes: meta.bytes, refPresent: typeof meta.ref === 'string' && Boolean(meta.ref) }; }) } : {}) })),
          logEpoch: snapshot.logEpoch, totalCount: snapshot.rows.totalCount, firstRowId: snapshot.rows.firstRowId,
          backgroundWorks: snapshot.backgroundWorks, pendingInteractionIds: Array.isArray(snapshot.pendingInteractions) ?
            snapshot.pendingInteractions.map(value => { const p = record(value); return { interactionId: p.interactionId, kind: p.kind }; }) : undefined });
        if (!s.lifecycle) {
          s.lifecycle = new SessionLifecycle(s.threadId, s.id, snapshot.logEpoch, g, warning(s.threadId),
            message => {
              if (!current(s, g)) return;
              if (message.method === 'thread/delta') {
                const params = record(message.params);
                const deltas = Array.isArray(params.deltas) ? params.deltas.map(value => {
                  const delta = record(value);
                  if (delta.kind !== 'turn.boundary') return delta;
                  const owned = s.ownTurns.delete(String(delta.providerTurnId));
                  if (delta.status !== 'completed' || !owned) return delta;
                  const row = s.state.snapshot?.rows.window.filter(row => row.kind === 'assistantText' && row.state === 'complete' && row.turnId === delta.providerTurnId && typeof row.entityId === 'string').at(-1);
                  return row ? { ...delta, providerCheckpointId: JSON.stringify(['zcode-checkpoint', 1, s.id, row.entityId]) } : delta;
                }) : [];
                io.send({ ...message, params: { ...params, deltas } });
                for (const delta of deltas) if (delta.kind === 'input.accepted' && typeof delta.clientRequestId === 'string') s.knowledge.reported(delta.clientRequestId);
              } else io.send(message);
            }, () => s.child.close(), s.cwd,
            s.backgroundTaskStore);
          s.lifecycle.baseline(snapshot);
        }
        project(s, f.payload);
      }
    } else if (m.method === 'interaction/requestUserInput' && (typeof m.id === 'string' || typeof m.id === 'number')) {
      const question = nativeQuestion(m.params);
      if (question.sessionId !== s.id) throw new Error('Question session identity mismatch');
      if (s.questions.has(question.requestId) || s.interactions.inspect(question.requestId, g)) return;
      if (s.questions.size) throw new Error('Concurrent questions unsupported');
      s.interactions.observe(question.requestId, g);
      const bbId = `zcode-question:${g}:${randomUUID()}`;
      s.questions.set(question.requestId, { rpcId: m.id, bbId, question, sent: false });
      flushQuestions(s);
    } else if (typeof m.method === 'string' && 'id' in m) {
      // Unexpected full-mode approvals and unsupported questions stay visible;
      // never silently approve.
      s.child.write({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Unsupported native interaction' } });
      send('error', { threadId: s.threadId, message: 'Unsupported native interaction; stop and inspect diagnostics' });
      services.observe?.({ event: 'unsupported-native-interaction', threadId: s.threadId,
        permission: m.method === 'interaction/requestPermission', autoAllow: false });
    }
  }
  async function command(s: Session, type: string, payload: unknown, commandId = randomUUID()): Promise<Record<string, unknown>> {
    const ack = record(await s.child.request('v4/command', { commandId, clientId: 'bb-zcode',
      sessionId: type === 'createSession' ? null : s.id, type, payload, issuedAt: Date.now() }));
    if (typeof ack.memoryEnabled === 'boolean') services.observe?.({ event: 'native-command-memory',
      threadId: s.threadId, sessionId: s.id, commandId, type, memoryEnabled: ack.memoryEnabled });
    if (ack.status !== 'accepted') {
      const error = new Error('Native command rejected; not sent again') as Error & { rejected: boolean };
      error.rejected = true; throw error;
    }
    return ack;
  }
  async function compactInput(s: Session, clientRequestId: string, instructions: string): Promise<Record<string, never>> {
    if (s.closing || s.detached) throw Error('Native session is not active');
    const snapshot = s.state.snapshot;
    if (!snapshot) throw Error('Native execution state is unknown');
    const execution = inspectExecution(snapshot, warning(s.threadId));
    if (!execution.known) throw Error('Native execution state is unknown');
    if (instructions && (execution.active || execution.waiting)) throw Error('Compaction with instructions requires an idle native session. Stop or wait, then select /compact again.');
    await s.beforeInput?.();
    await s.refreshAuth?.(s.child);
    if (!current(s, s.generation) || s.closing) throw Error('Native session stopped before compact');
    const id = randomUUID(); s.compactions.begin(id, clientRequestId);
    services.observe?.({ event: 'compact-requested', threadId: s.threadId, sessionId: s.id, commandId: id,
      clientRequestId, path: instructions ? 'session/compact' : 'v4/command', instructionLength: instructions.length });
    try {
      if (instructions) {
        const result = record(await s.child.request('session/compact', { sessionId: s.id, inputId: id, instructions }));
        const compact = record(result.compact);
        if (compact.state !== 'accepted' || compact.inputId !== id) throw Error('Native compact admission was not confirmed; not sent again');
      } else await command(s, 'compact', {}, id);
    } catch (error) { s.compactions.reject(id); throw error; }
    if (!current(s, s.generation) || s.closing) throw Error('Native session stopped before compact ACK; reconcile before retry');
    s.compactions.accept(id);
    services.observe?.({ event: 'compact-ack-accepted', threadId: s.threadId, commandId: id, clientRequestId, ownership: 'native' });
    if (s.state.snapshot) s.compactions.project(s.state.snapshot);
    return {};
  }
  async function waitSnapshot(s: Session): Promise<void> {
    const end = Date.now() + 20_000;
    while (!s.state.snapshot) { if (!current(s, s.generation) || Date.now() > end) throw new Error('Native snapshot unavailable'); await delay(20); }
  }
  async function mentionInput(s: Session, input: readonly unknown[], clientRequestId: string) {
    if (!s.knowledge.started && s.skillRoots.length && s.mentionCatalogue) {
      s.bbSkills = bbOnlySkills(s.skillRoots, await s.mentionCatalogue('skills')).skills;
    } else if (s.knowledge.started) s.bbSkills = s.knowledge.skills;
    const selections = selectedMentions(input);
    const catalogues = s.mentionCatalogues; let skills: unknown;
    const converted = await convertMentions(input, async m => {
      const bbSkill = m.source === 'skill' && s.bbSkills.find(skill => skill.name === m.name);
      if (bbSkill) return { name: bbSkill.name, path: bbSkill.path, source: 'skill', origin: m.origin, loadWith: 'file' as const };
      if (!s.mentionCatalogue) throw Error('Native mention catalogue unavailable');
      const side = m.source === 'skill' ? 'skills' : 'commands';
      const started = performance.now(), hit = catalogues.has(side);
      if (!hit) catalogues.set(side, s.mentionCatalogue(side));
      const pending = catalogues.get(side)!;
      let catalogue: unknown;
      try { catalogue = await pending; }
      catch (error) {
        // A transient CLI failure must not poison later mentions in this session.
        if (catalogues.get(side) === pending) catalogues.delete(side);
        throw error;
      }
      services.observe?.({ event: 'mention-catalogue', threadId: s.threadId, sessionId: s.id, side, hit, elapsedMs: performance.now() - started });
      if (side === 'skills' && skills === undefined) skills = await s.child.request('skills/referenceCatalog',
        { sessionId: s.id, workspace: { workspacePath: s.cwd, workspaceKey: s.cwd } });
      return resolveMentionTarget(m, catalogue, skills);
    });
    if (selections.length) services.observe?.({ event: 'mention-input', threadId: s.threadId, sessionId: s.id, clientRequestId,
      selections, targets: converted.targets });
    return converted.input;
  }
  async function attach(p: Record<string, unknown>, resume: boolean, prepared?: RuntimeSetup, canonical?: string): Promise<unknown> {
    await listenOwnership();
    const threadId = string(p.threadId), cwd = services.ownership ? realpathSync(string(p.cwd)) : string(p.cwd), options = record(p.options);
    services.observe?.({ event: 'thread-construction-fields', threadId, resume, fields: Object.keys(p),
      optionFields: Object.keys(options), envNames: Object.keys(record(options.envVars ?? {})),
      providerOptionFields: Object.keys(record(options.providerOptions ?? {})),
      dynamicToolCount: Array.isArray(p.dynamicTools) ? p.dynamicTools.length : 0 });
    const execution = currentExecution(options, String(p.instructionMode), p.disallowedTools);
    if (!threadId.trim()) throw new Error('Canonical thread identity required');
    if (execution.envVars.BB_THREAD_ID !== undefined && execution.envVars.BB_THREAD_ID !== (canonical ?? threadId))
      throw new Error('Environment thread identity conflict');
    if (sessions.has(threadId)) throw new Error('Thread already attached');
    if (!resume && createdIdentities.has(threadId) && !prepared) throw new Error('Created native identity requires recovery/resume; no duplicate create');
    const setup = prepared ?? await services.prepare(cwd, execution, { threadId, ...(resume ? { providerThreadId: string(p.providerThreadId) } : {}) });
    if (setup.resumeSessionId) { resume = true; p = { ...p, providerThreadId: setup.resumeSessionId }; }
    Object.assign(execution, await services.validateSelection(execution.model, execution.reasoning, execution.authMode, execution.accountPlan));
    const { model, reasoning } = execution;
    if (closing) throw new Error('Bridge is shutting down; resume required');
    const g = ++generation;
    const s: Session = { threadId, cwd, model, reasoning, id: resume ? string(p.providerThreadId) : '', generation: g,
      auth: setup.auth, refreshAuth: setup.refreshAuth, beforeInput: setup.beforeInput, state: new ConversationState(warning(threadId)), decoder: new FrameDecoder(warning(threadId)),
      lifecycle: null, correlation: new CommandCorrelation(), detached: false, closing: false, subscription: null,
      options: execution.signature, construction: { ...p }, memoryEnabled: execution.memoryEnabled, instructionMode: String(p.instructionMode), timers: new Map(),
      interactions: new InteractionArbiter(), questions: new Map(), steerRequests: new Set(), ownTurns: new Set(), forkHistory: setup.forkHistory === true,
      inputAccepted: setup.inputAccepted, resolveStartInput: setup.resolveStartInput,
      pendingNativeId: setup.createSessionId ?? setup.resumeSessionId,
      compactions: new CompactionProjection(deltas => send('thread/delta', { threadId, deltas: deltas.map(d => threadDeltaSchema.parse(d)) }), pluginId + '/compaction'),
      contextUsage: new ContextUsageProjection(delta => send('thread/delta', { threadId, deltas: [delta] })),
      mentionCatalogue: setup.mentionCatalogue, backgroundTaskStore: setup.backgroundTaskStore, knowledgeStore: setup.knowledgeStore,
      knowledge: new SessionKnowledge(setup.knowledgeStore), skillRoots: structuredClone(skillRoots), bbSkills: [],
      mentionCatalogues: new Map(), child: null as unknown as NativeProcess };
    sessions.set(threadId, s);
    let starting = true;
    try {
      const create = (launch: Launch) => {
        if (closing || s.closing) throw Error('Native attachment stopped before startup');
        const child = new NativeProcess(launch, g, threadId, (m, gen) => {
        if (starting || s.child !== child) return;
        try { nativeMessage(s, m, gen); } catch { void died(s, new Error('Native projection failed; reconcile before retry'), gen); }
      }, (error, gen) => { if (starting || s.child !== child) return; void died(s, error, gen).catch(() => {
        services.observe?.({ event: 'native-death-cleanup-unresolved', threadId: s.threadId, generation: gen });
        send('error', { threadId: s.threadId, providerThreadId: s.id, message: 'Owned native cleanup unresolved; recovery required' });
      }); });
      s.child = child;
      return child;
      };
      s.child = setup.start ? await setup.start(create) : create(setup.launch);
      starting = false;
      if (closing || s.closing) throw Error('Native attachment stopped during startup');
      await setup.configure(s.child);
      let mcpServers: unknown[] | undefined;
      let bbToolsWarning: string | undefined;
      const tools = Array.isArray(p.dynamicTools) ? p.dynamicTools as DynamicTool[] : [];
      if (tools.length) {
        const config = await readNativeMcp(cwd, setup.launch.env.HOME);
        if (config.reason) bbToolsWarning = config.reason;
        else {
          const endpoint = new BbToolEndpoint(tools, value => io.send(value as Parameters<typeof io.send>[0]), () => ({
            threadId, providerThreadId: s.id,
            turnId: s.state.snapshot?.rows.window.slice().reverse().find(row => row.kind === 'turnHeader' && row.state === 'running')?.turnId as string ?? null }), config.servers!.map(server => server.name));
          s.bbTools = endpoint;
          try { await endpoint.listen(); mcpServers = [...config.servers!, endpoint.declaration()]; }
          catch { await endpoint.close(); delete s.bbTools; bbToolsWarning = 'The local BB tool endpoint could not start.'; }
        }
      }
      if (!current(s,g) || s.closing) { await s.bbTools?.close(); throw Error('Native attachment stopped before construction'); }
      services.observe?.({event:'bb-tools-attachment',threadId,generation:g,resume,toolCount:tools.length,
        attached:Boolean(s.bbTools),fallbackReason:bbToolsWarning ?? null,endpoint:s.bbTools?.url,
        inheritedNames:mcpServers?.slice(0,-1).map(value => record(value).name)});
      const validateWorking = (snapshot: unknown) => {
        if (!setup.validateSnapshot) return;
        const available = setup.validateSnapshot(snapshot);
        if (!available.some(m => m.model === s.model && m.supportedReasoningEfforts.some(e => e.reasoningEffort === s.reasoning)))
          throw Error('Selected model/reasoning unavailable in the working ZCode catalogue; refresh models and retry. No input was sent.');
      };
      if (!resume) {
        setup.markCreatePending?.();
        const snapshot = record(await s.child.request('session/create', {
          ...(setup.createSessionId ? { sessionId: setup.createSessionId } : {}),
          workspace: { workspacePath: cwd, workspaceKey: cwd }, mode: 'yolo', persistence: 'deferred',
          titleGenerationEnabled: false, toolDenylist: execution.toolDenylist, ...(mcpServers ? {mcpServers} : {}) }));
        // A known deferred create has no persisted history or input. Rejecting
        // its catalogue must leave the BB thread eligible for an ordinary start.
        try { validateWorking(snapshot); }
        catch (error) { setup.clearRejectedCreate?.(); throw error; }
        s.id = string(record(snapshot.session).sessionId);
        createdIdentities.set(threadId, s.id);
        send('thread/identity', { threadId, providerThreadId: s.id });
        setup.bindSession?.(s.id);
      }
      if (resume) {
        // A new process has no resident session. Apply options before V4
        // subscribe can load a resident with the native default tool set.
        let snapshot: unknown;
        try { snapshot = await s.child.request('session/resume', { sessionId: s.id,
          workspace: { workspacePath: cwd, workspaceKey: cwd }, toolDenylist: execution.toolDenylist, ...(mcpServers ? {mcpServers} : {}) }); }
        catch (error) {
          if (!setup.recoverCreate) throw error;
          // A deferred session without accepted input may not have reached disk.
          // Reuse its precommitted identity; native refuses duplicate IDs both
          // in memory and on disk. Never substitute a second random identity.
          snapshot = await s.child.request('session/create', { sessionId: s.id, workspace: { workspacePath: cwd, workspaceKey: cwd },
            mode: 'yolo', persistence: 'deferred', titleGenerationEnabled: false, toolDenylist: execution.toolDenylist, ...(mcpServers ? {mcpServers} : {}) });
        }
        validateWorking(snapshot);
        if (setup.resumeSessionId && await resolveFirstInput(s)) {
          // A prior replacement was accepted before its binding write. This
          // plain start is a new first edit, not recovery of an empty create.
          // Settle the probe before creating/publishing a fresh identity.
          await stop(s, 'release');
          const { providerThreadId: _previous, ...fresh } = p;
          return attach(fresh, false, await services.prepareStart!(cwd, execution, threadId), canonical);
        }
        if (setup.resumeSessionId) setup.bindSession?.(s.id);
        if (!current(s, g) || s.closing) throw Error('Native attachment stopped before identity');
        send('thread/identity', { threadId, providerThreadId: s.id });
      }
      services.observe?.({ event: 'session-tool-denylist', threadId, sessionId: s.id, resume, toolDenylist: execution.toolDenylist });
      send('thread/delta', { threadId, deltas: [{ kind: 'session.reset' }] });
      s.contextUsage.reset();
      if (bbToolsWarning) send('thread/delta', {threadId,deltas:[{kind:'provider.warning',category:'general',
        summary:`BB plugin tools are unavailable in this session. ${bbToolsWarning} Native MCP configuration is unchanged; ordinary ZCode work remains available.`}]});
      const startGuidance = !resume && execution.authMode === 'desktop' ? services.startGuidance?.() : null;
      if (startGuidance) send('thread/delta', { threadId, deltas: [{ kind: 'provider.warning', category: 'general', summary: startGuidance }] });
      await s.child.request('v4/conversation/subscribe', { topic: `conversation/${s.id}`, connectionId: randomUUID(),
        clientMode: 'desktop-continuous', workspace: { workspacePath: cwd, workspaceKey: cwd } });
      await waitSnapshot(s);
      await setup.readySession?.(s.child, s.id, s.knowledge);
      if (!resume) {
        const notices: string[] = [];
        for (const read of [compatibilityMessage, () => pluginUpdateMessage(p)]) {
          try { const message = read(); if (message) notices.push(message); }
          catch { /* Optional local information must not prevent the first input. */ }
        }
        if (notices.length) send('thread/delta', { threadId, deltas: [{ kind: 'provider.warning', category: 'general', summary: notices.join(' ') }] });
      }
      for (const summary of setup.warnings ?? []) {
        if (summary) send('thread/delta', { threadId, deltas: [{ kind: 'provider.warning', category: 'general', summary }] });
      }
      return { providerThreadId: s.id };
    } catch (e) {
      if (s.id) send('error', { threadId, providerThreadId: s.id, message: 'Native attach failed; preserve identity and reconcile binding before retry' });
      closePending(s);
      await s.bbTools?.close();
      if (s.child) await s.child.close(); s.detached = true; sessions.delete(threadId); throw e;
    }
  }
  async function died(s: Session, error: Error, g: number): Promise<void> {
    if (!current(s, g) || s.closing) return;
    s.closing = true;
    await s.bbTools?.close();
    cancelQuestions(s);
    closePending(s);
    try {
      s.compactions.settle('failed');
      if (s.lifecycle) await s.lifecycle.processDied(g, s.id, s.correlation);
      send('error', { threadId: s.threadId, providerThreadId: s.id, message: error.message });
    } finally { await s.child.close(); s.detached = true; }
  }
  function stop(s: Session, intent: 'interrupt' | 'release'): Promise<void> {
    return s.stopping ??= stopOwned(s, intent);
  }
  async function stopOwned(s: Session, intent: 'interrupt' | 'release'): Promise<void> {
    s.closing = true;
    await s.bbTools?.close();
    cancelQuestions(s);
    closePending(s);
    s.compactions.settle('interrupted');
    if (!s.detached) {
      // Actual ownership is settled by group cleanup. Native stop is best effort,
      // bounded independently of60s general RPC timeout; no prompt is sent.
      const snapshot = s.state.snapshot;
      const fg = snapshot?.control && record(snapshot.control).activeWorks;
      const works = Array.isArray(fg) ? fg : [];
      const active = works.find(w => typeof record(w).foregroundExecutionId === 'string');
      if (active && intent === 'interrupt') await Promise.race([command(s, 'stop', { expectedForegroundExecutionId: record(active).foregroundExecutionId }).catch(() => {}), delay(1000)]);
      const background = Array.isArray(snapshot?.backgroundWorks) ? snapshot.backgroundWorks : [];
      const cancellations = background.filter(w => ['running', 'resultPending'].includes(String(record(w).status)))
        .map(w => {
          const value = record(w).workId;
          if (typeof value !== 'string' || !value.trim()) {
            services.observe?.({ event: 'background-cancel-unconfirmed', threadId: s.threadId, sessionId: s.id, reason: 'missing-work-identity' });
            return Promise.resolve();
          }
          const workId = value;
          return command(s, 'cancelBackgroundWork', { workId }).then(() => {
            services.observe?.({ event: 'background-cancel-ack', threadId: s.threadId, sessionId: s.id, workId });
          }).catch(() => {
            services.observe?.({ event: 'background-cancel-unconfirmed', threadId: s.threadId, sessionId: s.id, workId });
          });
        });
      if (cancellations.length) await Promise.race([Promise.all(cancellations), delay(1000)]);
      if (s.lifecycle) await s.lifecycle.stop(intent, s.generation, s.id, s.correlation);
      else if (await s.child.close()) throw new Error('Owned native process group remains');
    } else if (await s.child.close()) throw new Error('Owned native process group remains');
    services.observe?.({ event: 'stop-settled-probes', threadId: s.threadId, sessionId: s.id,
      pid: s.child.child.pid, nativePid: s.child.nativePid, probes: s.child.cleanupObservations,
      foreground: s.state.snapshot?.control, backgroundWorkIds: Array.isArray(s.state.snapshot?.backgroundWorks) ?
        (s.state.snapshot!.backgroundWorks as unknown[]).map(w => record(w).workId).filter(id => typeof id === 'string') : [] });
    s.detached = true; sessions.delete(s.threadId);
  }
  async function releaseBinding(threadId: string, cwd: string): Promise<void> {
    const id = sessions.get(threadId)?.id ?? services.boundSession?.(threadId, cwd);
    if (!id) return;
    const local = [...sessions.values()].find(session => session.id === id && !session.detached);
    if (local) await stop(local, 'release');
    else {
      const ownership = services.ownership?.(), route = ownership?.session(id);
      const owner = route && ownership!.owner(ownership!.key(route.store, id));
      if (owner?.phase === 'running' || owner?.phase === 'reserved') await ownership!.route(ownership!.key(route!.store, id), { type: 'release', source: id });
    }
    if (services.releasedSession && !services.releasedSession(id)) throw Error('Previous native runtime settlement unresolved; binding was not replaced');
  }
  async function forkThread(p: Record<string, unknown>): Promise<unknown> {
    await listenOwnership();
    if (!services.ownership || !services.prepareFork) throw Error('Native fork ownership unavailable');
    const ownership = services.ownership(), threadId = string(p.threadId), source = string(p.sourceProviderThreadId), cwd = realpathSync(string(p.cwd));
    const execution = currentExecution(p.options, String(p.instructionMode), p.disallowedTools);
    const canonical = execution.envVars.BB_THREAD_ID ?? threadId;
    if (threadId !== canonical && (!threadId.startsWith(canonical + ':rewind:') || threadId === canonical + ':rewind:')) throw Error('Fork routing/context identity conflict');
    let entity = ':tip';
    if (p.sourceProviderCheckpointId !== undefined) {
      let checkpoint: unknown;
      try { checkpoint = JSON.parse(string(p.sourceProviderCheckpointId)); } catch { throw Error('Invalid native checkpoint'); }
      if (!Array.isArray(checkpoint) || checkpoint.length !== 4 || checkpoint[0] !== 'zcode-checkpoint' || checkpoint[1] !== 1 || checkpoint[2] !== source || typeof checkpoint[3] !== 'string' || !checkpoint[3]) throw Error('Checkpoint does not identify this source');
      entity = checkpoint[3];
    }
    // Effective directories, rather than BB environment IDs, determine scope.
    if (ownership.session(source)?.cwd !== cwd) throw Error('Cross-workspace native fork is unavailable; no native fork sent');
    const operation = ownership.forkAttempt(JSON.stringify([threadId, source, entity]));
    services.observe?.({ event: 'fork-request', threadId, source, operation, bridgePid: process.pid, selectedCheckpoint: entity !== ':tip' });
    if (threadId !== canonical) {
      const previous = ownership.operation(`stage:${threadId}`) as Stage | undefined;
      if (previous && (previous.canonical !== canonical || previous.operation !== operation || previous.cleanupRequested)) throw Error('Staging operation was discarded or changed');
      ownership.saveOperation(`stage:${threadId}`, previous ?? { canonical, operation, source, entity, cwd, execution, cleanupRequested: false } satisfies Stage);
    }
    const task = (async () => {
      const result = await requestConversationFork(services, execution, source, operation, entity, cwd, { ...runtimePreferences, memoryEnabled: execution.memoryEnabled });
      const childId = string(result.child);
      const stage = ownership.operation(`stage:${threadId}`) as Stage | undefined;
      if (threadId !== canonical && stage?.cleanupRequested) throw Error('Staging preparation was stopped; source and BB history are unchanged');
      const current = sessions.get(threadId);
      if (current?.id === childId && !current.closing && !current.detached) return { providerThreadId: childId };
      if (threadId === canonical) await releaseBinding(threadId, cwd);
      const setup = await services.prepareFork!(cwd, execution, { threadId, canonical, providerThreadId: childId, operation });
      if (threadId !== canonical && (ownership.operation(`stage:${threadId}`) as Stage).cleanupRequested) throw Error('Staging preparation stopped before identity');
      return attach({ ...p, providerThreadId: childId }, true, setup, canonical);
    })();
    forkTasks.set(threadId, task);
    try { return await task; }
    finally { if (forkTasks.get(threadId) === task) forkTasks.delete(threadId); }
  }
  async function discardStage(threadId: string, stage: Stage): Promise<void> {
    const ownership = services.ownership!();
    stage.cleanupRequested = true; ownership.saveOperation(`stage:${threadId}`, stage);
    // No identity notification/discard/TTL is required to retain this request.
    await forkTasks.get(threadId)?.catch(() => {});
    const session = sessions.get(threadId);
    if (session) await stop(session, 'release');
    const operation = ownership.operation(stage.operation) as { phase: string } | undefined;
    if (operation && ['dispatched', 'committed'].includes(operation.phase)) await requestConversationFork(services, stage.execution,
      stage.source, stage.operation, stage.entity, stage.cwd, { ...runtimePreferences, memoryEnabled: stage.execution.memoryEnabled });
    else if (operation?.phase === 'reserved') ownership.saveOperation(stage.operation, { ...operation, phase: 'rejected' });
    stage.discarded = true; ownership.saveOperation(`stage:${threadId}`, stage);
  }
  async function dispatch(method: string, value: unknown): Promise<unknown> {
    if (closing) throw new Error('Bridge is shutting down; resume required');
    if (method === 'initialize') { initializeParamsSchema.parse(value); return { protocolVersion: PROVIDER_BRIDGE_PROTOCOL_VERSION, capabilities }; }
    if (method === 'skills/configure') {
      skillRoots = structuredClone(skillsConfigureParamsSchema.parse(value).roots);
      for (const s of sessions.values()) if (!s.knowledge.started) s.skillRoots = structuredClone(skillRoots);
      return { ok: true };
    }
    if (method === 'provider/health') {
      const options = record(record(value).providerOptions ?? {});
      return services.health(options.authMode === undefined ? undefined : authMode(options.authMode));
    }
    if (method === 'provider/installation/status') return services.installation();
    if (method === 'provider/usage') return services.usage ? services.usage() : { supported: false };
    if (method === 'provider/installation/run') return { available: false, message: 'Install ZCode Desktop yourself; no automatic updates' };
    if (method === 'model/list') {
      const p = modelListParamsSchema.parse(value), options = record(p.providerOptions ?? {});
      const env = record(p.envVars ?? {});
      const result = record(await (services.catalogue ?? services.models)(p.cwd, authMode(options.authMode ?? env.BB_ZCODE_AUTH_MODE)));
      return { ...result, selectedOnlyModels: [] };
    }
    if (method === 'thread/start') {
      const p = threadStartParamsSchema.parse(value);
      if (!services.prepareStart) return attach(p, false);
      await listenOwnership();
      const execution = currentExecution(p.options, p.instructionMode, p.disallowedTools);
      if (execution.envVars.BB_THREAD_ID !== undefined && execution.envVars.BB_THREAD_ID !== p.threadId) throw Error('Environment thread identity conflict');
      const local = sessions.get(p.threadId);
      if (local && services.pendingStart?.(p.threadId, p.cwd) && !local.closing && !local.detached) {
        if (!local.resolveStartInput) throw Error('Pending first-start input requires reconciliation before identity reuse');
        if (!await resolveFirstInput(local)) return { providerThreadId: local.id };
      }
      await releaseBinding(p.threadId, p.cwd);
      const setup = await services.prepareStart(p.cwd, execution, p.threadId);
      return attach(p, false, setup);
    }
    if (method === 'thread/fork') return forkThread(threadForkParamsSchema.parse(value));
    if (method === 'turn/steer') {
      const p = turnSteerParamsSchema.parse(value), s = sessions.get(p.threadId);
      if (!s || s.closing || s.detached || s.id !== p.providerThreadId) throw new Error('Native session is not active');
      const snapshot = s.state.snapshot;
      if (!snapshot) throw new Error('Native active turn is unknown');
      const execution = inspectExecution(snapshot, warning(s.threadId));
      const active = snapshot.rows.window.filter(r => r.kind === 'turnHeader' && r.state === 'running');
      if (!execution.known || !execution.foregroundActive || active.length !== 1 || active[0]!.turnId !== p.expectedTurnId)
        throw new Error('Native active turn does not match expectedTurnId');
      const compact = compactSelection(p.input);
      if (compact) return compactInput(s, p.clientRequestId, compact.instructions);
      // Like Codex, steer keeps the active turn's execution settings. New
      // composer options take effect on the next ordinary turn/start.
      const options = { ...executionOptions(s.construction.options, s.instructionMode, s.construction.disallowedTools),
        model: s.model, reasoning: s.reasoning, authMode: s.auth.source(), accountPlan: s.auth.accountPlan() };
      if (s.steerRequests.has(p.clientRequestId)) throw new Error('Duplicate steer request');
      const converted = convertAttachments(await mentionInput(s, p.input, p.clientRequestId), s.cwd);
      if (converted.attachments.some(a => a.kind === 'image')) {
        const models = record(await services.models(s.cwd, options.authMode, options.accountPlan)).models;
        requireImageCapability(Array.isArray(models) ? models : [], options.model);
      }
      await s.beforeInput?.();
      await s.refreshAuth?.(s.child);
      const refs = await createAttachmentRefs(converted.attachments, s.id, (method, params) => s.child.request(method, params));
      if (!current(s, s.generation) || s.closing) throw new Error('Native session stopped before steer');
      // Completion after validation is allowed to admit an ordinary native turn.
      // Never use startNow or put an ACKed input in another BB queue.
      const id = randomUUID(); s.steerRequests.add(p.clientRequestId);
      services.observe?.({ event: 'steer-requested', threadId: s.threadId, sessionId: s.id, commandId: id,
        clientRequestId: p.clientRequestId, expectedTurnId: p.expectedTurnId, requestedDelivery: 'guide', attachments: converted.metadata,
        model: options.model, reasoning: options.reasoning, authSource: options.authMode,
        composerModel: p.options.model, composerReasoning: p.options.reasoningLevel });
      const ack = await command(s, 'sendText', { text: converted.text, ...(refs.length ? { attachments: refs } : {}),
        requestedDelivery: 'guide', mode: 'yolo', planEnabled: false,
        modelSelection: { providerId: nativeAccount(options.accountPlan).id, modelId: options.model, options: { reasoningLevel: options.reasoning } } }, id);
      const admitted = record(ack.result);
      if (admitted.type !== 'inputAccepted' || admitted.inputId !== id || !['queue', 'startNow'].includes(String(admitted.delivery)))
        throw new Error('Native steer ACK identity is unconfirmed; not sent again');
      if (!current(s, s.generation) || s.closing) throw new Error('Native session stopped before steer ACK');
      io.send({ jsonrpc: '2.0', method: 'thread/delta', params: { threadId: s.threadId,
        deltas: [threadDeltaSchema.parse({ kind: 'input.accepted', clientRequestId: p.clientRequestId, providerTurnId: p.expectedTurnId })] } });
      services.observe?.({ event: 'steer-ack-accepted', threadId: s.threadId, commandId: id, clientRequestId: p.clientRequestId,
        providerTurnId: p.expectedTurnId, ownership: 'native' });
      return {};
    }
    if (method === 'thread/resume') return attach(threadResumeParamsSchema.parse(value), true);
    if (method === 'thread/stop' || method === 'thread/discard') {
      const p = method === 'thread/stop' ? threadStopParamsSchema.parse(value) : threadDiscardParamsSchema.parse(value);
      const stage = services.ownership?.().operation(`stage:${p.threadId}`) as Stage | undefined;
      if (stage) { await discardStage(p.threadId, stage); return {}; }
      const s = sessions.get(p.threadId);
      if (s && s.id !== p.providerThreadId) {
        const pending = p.providerThreadId === p.threadId && s.pendingNativeId && services.pendingStart?.(p.threadId, s.cwd) &&
          services.boundSession?.(p.threadId, s.cwd) === s.pendingNativeId;
        if (!pending) throw new Error('Session identity mismatch');
      }
      if (s) await stop(s, 'intent' in p && p.intent === 'interrupt' ? 'interrupt' : 'release');
      return {};
    }
    if (method === 'turn/start') {
      const p = turnStartParamsSchema.parse(value); let s = sessions.get(p.threadId);
      if (!s || s.detached || s.id !== p.providerThreadId) throw new Error('Resume required; no automatic context replacement');
      const compact = compactSelection(p.input);
      if (compact) return compactInput(s, p.clientRequestId, compact.instructions);
      selectedMentions(p.input); // Unsupported selection fails before reconfiguration.
      const previous = record(s.construction.options);
      const reconciledOptions = { ...p.options, envVars: p.options.envVars === undefined ? previous.envVars ?? {} : p.options.envVars };
      const execution = currentExecution(reconciledOptions, s.instructionMode, s.construction.disallowedTools);
      if (execution.envVars.BB_THREAD_ID !== undefined && execution.envVars.BB_THREAD_ID !== p.threadId)
        throw new Error('Environment thread identity conflict');
      Object.assign(execution, await services.validateSelection(execution.model, execution.reasoning, execution.authMode, execution.accountPlan));
      if (execution.signature !== s.options) {
        const construction = s.construction, id = s.id, before = s.state.snapshot;
        await stop(s, 'release');
        // Same persisted native session, fresh launch options. No create fallback.
        await attach({ ...construction, options: reconciledOptions, providerThreadId: id }, true);
        s = sessions.get(p.threadId)!;
        const after = s.state.snapshot;
        // v4-gateway defaultLogEpoch is publisher/process-local, not durable
        // history identity. A new epoch alone cannot mean context loss.
        const retained = retainedRows(before, after);
        services.observe?.({ event: 'replacement-retention', threadId: s.threadId, sessionId: s.id,
          beforeEpoch: before?.logEpoch, afterEpoch: after?.logEpoch, beforeRows: before?.rows.totalCount,
          afterRows: after?.rows.totalCount, retained, difference: retentionDifference(before, after),
          scope: 'semantic visible native rows including unknown fields, not full cold context proof' });
        send('session/replaced', { threadId: s.threadId, providerThreadId: s.id,
          reason: 'Launch settings changed; the same native session was resumed. Memory and subagent changes apply to this ordinary turn; steering keeps active settings.',
          contextLost: false, showRuntimeNote: true });
      }
      // Source selection is per turn, never a credential in launch options.
      s.auth.setMode(execution.authMode, execution.accountPlan);
      const previousExecution = executionOptions(previous, s.instructionMode, s.construction.disallowedTools);
      if (execution.authMode !== previousExecution.authMode || execution.accountPlan !== previousExecution.accountPlan ||
          execution.model !== s.model || execution.reasoning !== s.reasoning) s.mentionCatalogues.clear();
      try { await s.beforeInput?.(); } catch (error) { await stop(s, 'release'); throw error; }
      await s.refreshAuth?.(s.child);
      if (s.knowledge.needsReconcile) {
        const history = record(await s.child.request('session/messages', { sessionId: s.id }));
        if (!Array.isArray(history.messages)) throw Error('Native active history unavailable after compaction');
        const retained = s.knowledge.reconcile(history.messages);
        services.observe?.({ event: 'bb-knowledge-compaction-reconciled', threadId: s.threadId, sessionId: s.id, retained });
      }
      s.construction = { ...s.construction, options: reconciledOptions };
      // Reconcile before mention expansion: both the file-read instruction and
      // the session block must use the same current skill files after rejection.
      if (s.resolveStartInput) await resolveFirstInput(s);
      const hidden = p.input.some(input => input.visibility === 'agent-only');
      s.knowledge.checkInput(p.clientRequestId, hidden);
      const converted = convertAttachments(await mentionInput(s, p.input, p.clientRequestId), s.cwd);
      if (converted.attachments.some(a => a.kind === 'image')) {
        const models = record(await services.models(s.cwd, execution.authMode, execution.accountPlan)).models;
        requireImageCapability(Array.isArray(models) ? models : [], execution.model);
      }
      const attachmentRefs = await createAttachmentRefs(converted.attachments, s.id, (method, params) => s.child.request(method, params));
      const id = randomUUID(); s.correlation.begin(id, p.clientRequestId, s.generation, Date.now() + 60_000);
      const pendingSession = s, pendingGeneration = s.generation;
      const unresolved = setTimeout(() => {
        if (current(pendingSession, pendingGeneration) && ['pending', 'unknown'].includes(pendingSession.correlation.status(id) ?? '')) {
          pendingSession.correlation.expire(Date.now());
          send('error', { threadId: pendingSession.threadId, message: 'Native input identity unresolved; reconcile before retry. The native process remains available; this input was not sent again.' });
        }
      }, 60_000); unresolved.unref();
      s.timers.set(id, unresolved);
        services.observe?.({ event: 'turn-requested-selection', threadId: s.threadId, sessionId: s.id, commandId: id,
        pid: s.child.child.pid, model: execution.model, reasoning: execution.reasoning });
      let dispatched = false;
      try {
        s.model = execution.model;
        s.reasoning = execution.reasoning;
        s.child.activity('active');
        services.observe?.({ event: 'attachment-input', threadId: s.threadId, sessionId: s.id, commandId: id, model: execution.model, attachments: converted.metadata });
        if (!s.knowledge.started && s.skillRoots.length) {
          const catalogue = s.mentionCatalogue ? await s.mentionCatalogue('skills') : { skills: [] };
          const resolved = bbOnlySkills(s.skillRoots, catalogue); s.bbSkills = resolved.skills;
          services.observe?.({ event: 'bb-skills-resolved', threadId: s.threadId, sessionId: s.id, ...resolved });
        }
        const block = [execution.instructions ? '[bb session instructions]\n' + execution.instructions : '', skillsBlock(s.bbSkills)].filter(Boolean).join('\n\n');
        if (s.forkHistory && !s.knowledge.started) {
          const history = record(await s.child.request('session/messages', { sessionId: s.id }));
          if (!Array.isArray(history.messages)) throw Error('Inherited active history unavailable; no input sent');
          s.knowledge.inherit(history.messages, block, s.bbSkills);
        }
        // The same persisted command record decides identity recovery and the
        // first instruction delivery. A prepared record is provably unsent.
        const text = s.knowledge.prepare(id, block, converted.text, s.bbSkills, p.clientRequestId);
        s.knowledge.dispatching(id);
        dispatched = true;
        await command(s, 'sendText', { text, ...(attachmentRefs.length ? { attachments: attachmentRefs } : {}), requestedDelivery: 'startNow', mode: 'yolo', planEnabled: false,
          modelSelection: { providerId: nativeAccount(execution.accountPlan).id, modelId: execution.model, options: { reasoningLevel: execution.reasoning } } }, id);
      } catch (e) {
        if (!dispatched || (e as { rejected?: boolean }).rejected) {
          s.knowledge.rejected(id);
          s.correlation.authoritative(id, s.generation, 'rejected');
          services.observe?.({ event: 'pending-closed', threadId: s.threadId, commandId: id, outcome: 'rejected' });
        }
        if (!(e instanceof NativeRequestTimeout)) await stop(s, 'release');
        throw e;
      }
      s.correlation.ack(id, s.generation);
      if (!hidden) s.knowledge.continued(p.clientRequestId);
      // ACK delivery/inputId/optional schema messageId are not authoritative
      // turn identity. project binds sourceCommandId -> turnHeader.turnId only.
      project(s); return {};
    }
    const e = new Error('Method not found') as Error & { code: number }; e.code = -32601; throw e;
  }
  const handleLine = createBridgeLineHandler({ handleParsedMessage(message) {
    // Reverse RPC responses bypass the per-thread request queue and have no
    // timeout: questions wait for a human or stop. Removed IDs are tombstones.
    if (message && typeof message === 'object' && !('method' in message) && 'id' in message) {
      for (const s of sessions.values()) if (!s.closing && !s.detached && s.bbTools?.handleResponse(message)) return;
      const response = record(message), bbId = response.id;
      if (typeof bbId !== 'string') return;
      const s = questionResponses.get(bbId);
      if (!s || !current(s, s.generation) || s.closing) return;
      const entry = [...s.questions].find(([, p]) => p.bbId === bbId);
      if (!entry) return;
      const [id, pending] = entry;
      try {
        if ('error' in response) throw new Error('Question delivery failed');
        const answer = nativeAnswer(pending.question, response.result);
        if (!s.interactions.propose(id, s.generation, 'reverseRpc', answer)) return;
        questionResponses.delete(bbId); s.questions.delete(id);
        s.child.write({ jsonrpc: '2.0', id: pending.rpcId, result: answer });
        services.observe?.({ event: 'question-response-dispatched', threadId: s.threadId, sessionId: s.id,
          requestId: id, bbId, generation: s.generation, action: answer.action });
      } catch {
        services.observe?.({ event: 'question-response-failed', threadId: s.threadId, requestId: id, generation: s.generation });
        send('error', { threadId: s.threadId, message: 'Question delivery or response failed; stop and reconcile before retry' });
        void stop(s, 'release').catch(() => send('error', { threadId: s.threadId, message: 'Owned cleanup unresolved; recovery required' }));
      }
      return;
    }
    const parsed = bridgeRequestEnvelopeSchema.safeParse(message);
    if (!parsed.success) return;
    const request = parsed.data;
    runBridgeRequest({ request, sendError: (id, code, msg, data) => io.sendError(id, code, msg, data),
      handleRequest: async r => {
        const key = r.params && typeof r.params === 'object' && 'threadId' in r.params ? String(r.params.threadId) : null;
        // Stop must be able to cut an outstanding turn/request; other per-thread
        // construction/mutation operations serialize without cross-thread locks.
        const task = async () => {
          const wholeStop = r.method === 'thread/stop' && key;
          if (wholeStop) services.observe?.({ event: 'whole-stop-request', threadId: key, rpcId: r.id });
          const questionStop = r.method === 'thread/stop' && key && Boolean(sessions.get(key)?.questions.size);
          if (questionStop) services.observe?.({ event: 'question-stop-request', threadId: key, rpcId: r.id });
          try {
            const result = await dispatch(r.method, r.params);
            // Pre-write result boundary: an exit before this observation is
            // necessarily before the UI-triggered stop RPC reply as well.
            if (questionStop) services.observe?.({ event: 'question-stop-result-dispatch', threadId: key, rpcId: r.id });
            if (wholeStop) services.observe?.({ event: 'whole-stop-result-dispatch', threadId: key, rpcId: r.id });
            io.sendResult(r.id, result);
          }
          catch (e) {
            if (e instanceof UnsupportedPlanError) {
              if (key) send('thread/delta', { threadId: key, deltas: [threadDeltaSchema.parse({ kind: 'provider.error', category: 'bad-request', message: e.message })] });
              io.sendError(r.id, -32602, e.message); return;
            }
            if ((e as Error).name === 'ZodError') { io.sendError(r.id, -32602, 'Invalid params'); return; }
            const code = (e as { code?: number }).code;
            if (code === -32601) { io.sendError(r.id, code, 'Method not found'); return; }
            const error = e instanceof AuthError && e.kind === 'unauthenticated' ? authRecovery() : e;
            if (error instanceof MissingExecutableError) { io.sendError(r.id, -32004, error.message); return; }
            throw error;
          }
        };
        if (key && r.method !== 'thread/stop' && r.method !== 'thread/discard') {
          const previous = operations.get(key) ?? Promise.resolve();
          const next = previous.catch(() => {}).then(task); operations.set(key, next);
          try { await next; } finally { if (operations.get(key) === next) operations.delete(key); }
        } else await task();
      } });
  } });
  return { handleLine, setPluginId(id: string) {
    if (sessions.size || !/^[a-z0-9-]+$/u.test(id)) throw Error('Invalid bridge plugin identity');
    pluginId = id;
  }, close() {
    return closing ??= (async () => {
      const outcomes = await Promise.allSettled([...sessions.values()].map(s => stop(s, 'interrupt')));
      if (outcomes.some(v => v.status === 'rejected')) {
        for (const s of sessions.values()) send('error', { threadId: s.threadId, providerThreadId: s.id,
          message: 'Owned cleanup unresolved during bridge shutdown; recovery required' });
        // Preserve the typed cleanup cause; the public diagnostic above is fixed.
        throw outcomes.find(v => v.status === 'rejected')!.reason;
      }
    })();
  },
    ownedPids: () => [...sessions.values()].map(s => s.child.child.pid).filter(Boolean) };
}
