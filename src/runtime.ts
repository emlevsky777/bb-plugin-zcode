import { SharedCredentialError } from './auth.ts';
import { existsSync, readFileSync, mkdirSync, writeFileSync, readdirSync, appendFileSync, unlinkSync, realpathSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { reasoningLevelSchema, providerHealthResultSchema, providerInstallationStatusSchema, providerUsageResultSchema } from '@get-bb/plugin-sdk/provider-bridge';
import { ReadOnlyAuth, AuthError, accountProviderId, nativeAccount, authMode } from './auth.ts';
import type { AuthMode, AccountPlan } from './auth.ts';
import { NativeProcess, childEnvironment, MissingExecutableError, classifyOwnedGroup } from './process.ts';
import { record, string } from './errors.ts';
import { scheduleDataMaintenance } from './data-maintenance.ts';
import { observerEnvironment } from './observer.ts';
import { runtimePreferences } from './bridge.ts';
import type { BridgeServices, RuntimeSetup } from './bridge.ts';
import type { executionOptions } from './options.ts';
import { discoverCompatibility, compareCompatibility, createFileIdentityCache, compatibilityFiles, fileIdentity, desktopVersion } from './compatibility.ts';
import { nativePaths, signInHint, configureZCodeLocation, resolveZCode } from './applications.ts';
import { claimNotice, diagnosticNoticeName, pluginUpdateNotice } from './messages.ts';
import { desktopMemoryEnabled } from './desktop-memory.ts';
import { desktopBuiltinPath, desktopBuiltinEnvironment, desktopBuiltinCandidate } from './desktop-builtin.ts';
import { fetchStartEntitlement, fetchStartBalance, decodeStartBalance } from './start-plan.ts';
import { fetchStartOffer, startOffer, startOfferContext, startClaimGuidance } from './start-offer.ts';
import { readDiscovery, peekDiscovery, discoveryScope } from './discovery-cache.ts';
import type { StartEntitlement, StartBalance } from './start-plan.ts';
import { startModelId } from './model-selection.ts';
import { SessionOwnership, legacySourceReleased } from './session-ownership.ts';
import type { SessionRoute } from './session-ownership.ts';
import { forkOwnedSession } from './conversation-fork.ts';
import type { SessionKnowledge } from './session-knowledge.ts';
export { nativePaths } from './applications.ts';
// Match Desktop's installed host/CLI executable identity. The main executable
// registers CLI/MCP children as dev.zcode.app/Foreground in LaunchServices.
// The supplied helper is dev.zcode.app.helper/UIElement (Desktop 3.14.4).
// A missing helper is an installation error; never fall back to the main app.
export const supportedRuntimeSha = 'b816e38656e70fb585fe2ab1ea010da89cda928dac1ccb5d83255fd18796da6e';
export async function waitNativeMcpReady(logs: string, child: NativeProcess, id: string,
  observe: (value: Record<string, unknown>) => void, timeout = 20_000): Promise<string | undefined> {
  // Logs are optional diagnostics, never a readiness gate before native input.
  void timeout;
  if (child.child.exitCode !== null || child.child.signalCode !== null) throw new Error('Native startup died before MCP readiness');
  let files: string[];
  try { files = readdirSync(logs).filter(f => f.endsWith('.jsonl')); } catch { files = []; }
  for (const file of files) {
    let text: string;
    try { text = readFileSync(join(logs, file), 'utf8'); } catch { continue; }
    for (const line of text.split('\n').filter(Boolean)) {
      let event: Record<string, unknown>;
      try { event = record(JSON.parse(line)); } catch { continue; }
      if (event.sessionId !== id) continue;
      if (event.event === 'mcp.startup.failed') {
        observe({ event: 'native-mcp-degraded', sessionId: id, generation: child.generation });
        continue;
      }
      if (event.event !== 'mcp.startup.completed') continue;
      let context: Record<string, unknown>, counts: Record<string, unknown>;
      try { context = record(event.context); counts = record(context.statusCounts); } catch { continue; }
      if (!Number.isSafeInteger(context.serverCount) || Number(context.serverCount) < 0 ||
          Object.values(counts).some(count => !Number.isSafeInteger(count) || Number(count) < 0) ||
          Object.values(counts).reduce<number>((sum, count) => sum + Number(count), 0) !== context.serverCount) {
        observe({ event: 'native-mcp-log-incomplete', sessionId: id, generation: child.generation });
        continue;
      }
      observe({ event: 'native-mcp-startup-observed', sessionId: id, generation: child.generation,
        serverCount: context.serverCount, connected: counts.connected ?? 0, disabled: counts.disabled ?? 0, failed: counts.failed ?? 0 });
      if (Number(counts.failed ?? 0) > 0) observe({ event: 'native-mcp-degraded', sessionId: id, generation: child.generation });
      return;
    }
  }
  observe({ event: 'native-mcp-pending', sessionId: id, generation: child.generation });
  return;
}

export function sessionDataDir(root: string, _cwd: string, threadId: string) {
  // Stable own session data; never a process HOME or legacy-path fallback.
  if (!threadId || !threadId.trim()) throw new Error('Canonical thread identity required');
  return join(root, 'sessions', encodeURIComponent(threadId));
}
let cachedDiscovery: (() => { installed: boolean; supported: boolean; sha256: string | null; version: string | null; tuple?: ReturnType<typeof discoverCompatibility> }) | undefined;
let discoveryPaths = '';
export function discovery() {
  const paths = nativePaths();
  const identity = JSON.stringify(paths);
  if (!cachedDiscovery || discoveryPaths !== identity) {
    discoveryPaths = identity;
    cachedDiscovery = createFileIdentityCache([...Object.values(paths), ...compatibilityFiles(paths)], () => {
  const installed = Object.values(paths).every(existsSync);
  if (!installed) return { installed, supported: false, sha256: null, version: null };
  const sha256 = createHash('sha256').update(readFileSync(paths.script)).digest('hex');
  const tuple = discoverCompatibility(paths, sha256);
  return { installed, supported: sha256 === supportedRuntimeSha, sha256, version: tuple.cli, tuple };
    });
  }
  return cachedDiscovery();
}
export function mapNativeModels(value: unknown, nativeDefault?: unknown, plan: AccountPlan = 'coding-plan') {
  const accountProviderId = nativeAccount(plan).id;
  if (!Array.isArray(value)) throw new Error('Native catalogue missing');
  const output: { id: string; model: string; displayName: string; description: string; isDefault: boolean;
    defaultReasoningEffort: string; supportedReasoningEfforts: { reasoningEffort: string; description: string }[]; supportsImage?: boolean }[] = [];
  const rejected = new Set<string>(), seen = new Set<string>();
  for (const item of value) {
    const m = record(item), ref = record(m.ref);
    if (ref.providerId !== accountProviderId) continue;
    // isr/session settings schema exposes disabled native models in the list.
    if (m.disabledReason !== undefined) {
      if (typeof m.disabledReason !== 'string' || !m.disabledReason.trim()) throw new Error('Malformed native model availability');
      continue;
    }
    const reasoning = record(m.reasoning);
    if (!Array.isArray(reasoning.levels) || !reasoning.levels.length || typeof reasoning.defaultLevel !== 'string') throw new Error('Native reasoning default unavailable');
    const levels = reasoning.levels.map(v => string(record(v).value));
    if (levels.some(v => !v.trim()) || new Set(levels).size !== levels.length || !levels.includes(reasoning.defaultLevel)) throw new Error('Malformed native reasoning catalogue');
    const model = string(ref.modelId);
    if (!model.trim() || seen.has(model)) throw new Error('Malformed or duplicate native model');
    seen.add(model);
    if (!reasoningLevelSchema.safeParse(reasoning.defaultLevel).success) {
      rejected.add(model);
      process.stderr.write(`ZCode model ${model}: default reasoning unsupported by bb SDK; model unavailable.\n`);
      continue;
    }
    const inputFormat = record(record(m.properties ?? {}).inputFormat ?? {});
    if (inputFormat.supportsImage !== undefined && typeof inputFormat.supportsImage !== 'boolean') throw new Error('Malformed native image capability');
    output.push({ id: model, model, displayName: typeof m.label === 'string' ? m.label : model, description: `ZCode native account ${nativeAccount(plan).label} model`, isDefault: false, defaultReasoningEffort: reasoning.defaultLevel, supportedReasoningEfforts: levels.filter(level => reasoningLevelSchema.safeParse(level).success).map(level => ({ reasoningEffort: level, description: level })), ...(typeof inputFormat.supportsImage === 'boolean' ? { supportsImage: inputFormat.supportsImage } : {}) });
  }
  if (!output.length) throw new Error(rejected.size ? 'Native model default reasoning unsupported by bb SDK; no supported models' : 'Native selected-plan catalogue empty');
  const fallback = record(nativeDefault ?? {});
  const selected = (plan === 'coding-plan' ? output.find(m => m.model === 'GLM-5.3') : undefined) ?? (fallback.providerId === accountProviderId ? output.find(m => m.model === fallback.modelId) : undefined);
  if (!selected && !rejected.has(String(fallback.modelId)) && !(plan === 'coding-plan' && rejected.has('GLM-5.3'))) throw new Error('Native selected-plan default unavailable; no invented fallback');
  if (selected) selected.isDefault = true;
  return output;
}
function validateEntitlement(value: unknown): StartEntitlement {
  const e = record(value);
  if (!Array.isArray(e.modelIds) || !e.modelIds.length || e.modelIds.some(id => typeof id !== 'string') ||
      typeof e.validUntil !== 'number' || !Number.isFinite(e.validUntil) || e.validUntil <= Date.now()) throw Error('Start entitlement expired or invalid');
  return { modelIds: e.modelIds, validUntil: e.validUntil };
}
export function createNativeServices(initialRoot = join(homedir(), '.local/share/bb-zcode'), dependencies: {
  discovery?: typeof discovery; auth?: ReadOnlyAuth; paths?: ReturnType<typeof nativePaths>;
  configure?: (child: NativeProcess) => Promise<void>;
  catalogueCache?: boolean;
  personalHome?: string;
  startBalance?: typeof fetchStartEntitlement;
  startSnapshot?: typeof fetchStartBalance;
  startOffer?: typeof fetchStartOffer;
  compatibility?: () => ReturnType<typeof compareCompatibility>;
} = {}) {
  let root = resolve(initialRoot);
  let ownership: SessionOwnership | undefined;
  const sessionOwnership = () => ownership ??= new SessionOwnership(root);
  let maintenanceTimer: ReturnType<typeof setInterval> | undefined;
  let explicitKeyPath: string | undefined;
  let catalogueEpoch = 0, stopped = false;
  type Catalogue = { models: ReturnType<typeof mapNativeModels>; entitlement?: StartEntitlement; transientFallback?: true };
  type CatalogueEntry = { scope: string; catalogue?: Catalogue | undefined; loading?: Promise<Catalogue> | undefined };
  const catalogues = new Map<string, CatalogueEntry>();
  let balanceLoading: { scope: string; promise: Promise<StartBalance> } | undefined;
  const catalogueLoads = new Set<Promise<Catalogue>>();
  let locationConfigured = false;
  const detect = dependencies.discovery ?? (() => {
    if (!locationConfigured) { configureZCodeLocation(root, evidence); locationConfigured = true; }
    return discovery();
  });
  const getPaths = () => dependencies.paths ?? nativePaths();
  const getBuiltin = (env = process.env) => {
    const paths = getPaths();
    return desktopBuiltinPath(paths.builtin, desktopVersion(compatibilityFiles(paths)[3]!), env, dependencies.personalHome ?? homedir());
  };
  const compatibility = () => dependencies.compatibility?.() ?? (() => {
    const d = detect(); return compareCompatibility('tuple' in d ? d.tuple! : discoverCompatibility(getPaths(), d.sha256));
  })();
  const children = new Set<NativeProcess>();
  const evidence = (value: Record<string, unknown>, evidenceRoot = root) => {
    mkdirSync(evidenceRoot, { recursive: true, mode: 0o700 });
    appendFileSync(join(evidenceRoot, 'service-evidence.ndjson'), JSON.stringify({ at: new Date().toISOString(), ...value }) + '\n', { encoding: 'utf8', mode: 0o600 });
  };
  const auth = dependencies.auth ?? new ReadOnlyAuth(undefined, undefined, (purpose, generation) => {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    appendFileSync(join(root, 'auth-metadata.ndjson'), JSON.stringify({ at: new Date().toISOString(), purpose, generation, fresh: true }) + '\n', { encoding: 'utf8', mode: 0o600 });
  });
  const selectedAuth = (mode: AuthMode = 'desktop', plan: AccountPlan = 'coding-plan') => dependencies.auth && mode === 'desktop' && plan === 'coding-plan' ? auth : auth.fork(mode, explicitKeyPath, plan);
  // A bb maintenance bridge may expire independently of a live thread bridge.
  // Share only the validated public catalogue, never credentials/identity/hash.
  // Pinned account capabilities are public config; authentication is checked
  // independently on every hit and every model request, never part of the key.
  const persistentCatalogue = dependencies.catalogueCache ?? !dependencies.configure;
  function cacheScope(d: ReturnType<typeof discovery>, mode: AuthMode = 'desktop', plan: AccountPlan = 'coding-plan'): string {
    const paths = getPaths();
    const scope = JSON.stringify({ version: 8, semantics: 'zai-selected-plan-session-create-v1', plan, root, runtime: d.sha256, cli: d.version, mode,
      credentialFileIdentity: fileIdentity(mode === 'desktop' ? [auth.path] : explicitKeyPath ? [explicitKeyPath] : []),
      desktop: desktopVersion(compatibilityFiles(paths)[3]!), config: fileIdentity([join(dependencies.personalHome ?? homedir(), '.zcode/cli/config.json'), join(dependencies.personalHome ?? homedir(), '.zcode/v2/telemetry-state.json')]),
      builtin: { bundled: fileIdentity([paths.builtin]), active: fileIdentity([getBuiltin()]) } });
    selectedAuth(mode, plan).read('catalogue-cache-validation');
    return scope;
  }
  async function balance(): Promise<StartBalance> {
    const d = detect(), paths = getPaths(), scope = cacheScope(d, 'desktop', 'start-plan');
    // Desktop access cadence, shared across catalogue/thread/Usage bridges.
    // No timer or per-turn offer probe; usage maintenance has no refresh reason.
    if (balanceLoading?.scope === scope) return balanceLoading.promise;
    const epoch = catalogueEpoch;
    const promise = (async () => {
      const catalogues = [paths.builtin, getBuiltin()].flatMap(file => { try { return [readFileSync(file, 'utf8')]; } catch { return []; } });
      const ids = [...new Set<string>(catalogues.flatMap(text => text.match(/"GLM-[^"\\]+"/g)?.map(s => JSON.parse(s)) ?? []))];
      const fresh = selectedAuth('desktop', 'start-plan'), version = desktopVersion(compatibilityFiles(paths)[3]!) ?? 'unknown';
      const env = { ...process.env, ...observerEnvironment(root) };
      const value = await readDiscovery(root, 'balance', discoveryScope(scope), 60_000, async () => {
      evidence({ event: 'start-balance-request' });
        return dependencies.startBalance
          ? { entitlement: await dependencies.startBalance(fresh, version, ids, env, dependencies.personalHome), usage: { status: 'error' as const, message: 'Injected entitlement has no quota amount.', accountEmail: null, planLabel: 'Start Plan' } }
          : await (dependencies.startSnapshot ?? fetchStartBalance)(fresh, version, ids, env, dependencies.personalHome);
      }, decodeStartBalance, v => v.validUntil ?? v.entitlement?.validUntil ?? Infinity,
      () => !stopped && epoch === catalogueEpoch && cacheScope(detect(), 'desktop', 'start-plan') === scope);
      if (stopped || epoch !== catalogueEpoch || cacheScope(detect(), 'desktop', 'start-plan') !== scope) throw Error('Balance scope changed; retry an independent operation.');
      evidence({ event: 'start-balance-result', modelIds: value.entitlement?.modelIds ?? [], validUntil: value.entitlement?.validUntil ?? null, usageStatus: value.usage.status });
      return value;
    })().finally(() => { if (balanceLoading?.promise === promise) balanceLoading = undefined; });
    balanceLoading = { scope, promise };
    return promise;
  }
  function checkStartPromotions() {
    try { return record(JSON.parse(readFileSync(join(root, 'account-selection.json'), 'utf8'))).checkStartPromotions === true; }
    catch { return false; }
  }
  function offerScope() {
    const version = desktopVersion(compatibilityFiles(getPaths())[3]!) ?? 'unknown';
    return discoveryScope(JSON.stringify({ semantics: 'marketing-claim-delivery-v2', root,
      credentialFileIdentity: fileIdentity([auth.path]),
      ...startOfferContext(version, process.env, dependencies.personalHome) }));
  }
  async function offer() {
    const scope = offerScope(), version = desktopVersion(compatibilityFiles(getPaths())[3]!) ?? 'unknown';
    return readDiscovery(root, 'claim-offer', scope, 10 * 60_000, async () => {
      if (!checkStartPromotions()) throw Error('Start promotion checks are off');
      evidence({ event: 'start-offer-request' });
      return (dependencies.startOffer ?? fetchStartOffer)(selectedAuth('desktop', 'start-plan'), version,
        { ...process.env, ...observerEnvironment(root) }, dependencies.personalHome);
    }, startOffer, () => Infinity, () => !stopped && checkStartPromotions() && scope === offerScope(), 10 * 60_000);
  }
  async function cachedCatalogue(loadRoot: string, scope: string, epoch: number, mode: AuthMode, plan: AccountPlan): Promise<Catalogue> {
    mkdirSync(loadRoot, { recursive: true, mode: 0o700 });
    const file = join(loadRoot, `catalogue-v3-${plan}.json`);
    let invalid: string | undefined;
    const readCache = (): Catalogue | undefined => {
      try {
      let value: Record<string, unknown>;
      let text: string;
      try { text = readFileSync(file, 'utf8'); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') { invalid = 'missing-public-cache'; return; }
        throw new Error('Catalogue cache inaccessible');
      }
      value = record(JSON.parse(text));
      if (Object.keys(value).sort().join(',') !== 'catalogue,scope' || typeof value.scope !== 'string') throw new Error('Catalogue cache envelope invalid');
      if (value.scope !== scope) { invalid = 'stale-public-cache'; return; }
      const raw = record(value.catalogue), models = raw.models;
      if (!Array.isArray(models)) throw new Error('Catalogue cache invalid');
      const normalized = mapNativeModels(models.map(model => {
        const m = record(model);
        return { label: m.displayName, ref: { providerId: nativeAccount(plan).id, modelId: m.model }, properties: { inputFormat: { supportsImage: m.supportsImage } }, reasoning: { defaultLevel: m.defaultReasoningEffort,
          levels: Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts.map(e => ({ value: record(e).reasoningEffort })) : [] } };
      }), { providerId: nativeAccount(plan).id, modelId: record(models.find(m => record(m).isDefault === true)).model }, plan);
      const entitlement = plan === 'start-plan' ? validateEntitlement(raw.entitlement) : undefined;
      const result = { models: normalized, ...(entitlement ? { entitlement } : {}) };
      if (entitlement && normalized.some(m => !entitlement.modelIds.includes(m.model))) throw Error('Stale Start models');
      if (JSON.stringify(raw) !== JSON.stringify(result)) throw new Error('Catalogue cache shape changed');
      evidence({ event: 'catalogue-shared-cache-hit' }, loadRoot);
      return result;
      } catch (error) {
        invalid = 'invalid-public-cache'; return;
      }
    };
    const hit = readCache(); if (hit) return hit;
    if (invalid) evidence({ event: 'catalogue-cache-recovery', reason: invalid,
      action: 'Reloading validated catalogue from ZCode; session/history retained' }, loadRoot);
    const value = await loadCatalogue(loadRoot, mode, plan);
    if (value.transientFallback) return value;
    const afterScope = cacheScope(detect(), mode, plan);
    if (stopped || epoch !== catalogueEpoch || root !== loadRoot)
      throw new Error('Catalogue root changed or runtime/config scope changed; retry after reconciliation');
    if (afterScope !== scope) {
      const before = JSON.parse(scope), after = JSON.parse(afterScope);
      delete before.builtin.active; delete after.builtin.active;
      if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Catalogue root changed or runtime/config scope changed; retry after reconciliation');
      // Desktop may have refreshed the active release during discovery. Return
      // the observed session catalogue, never publish under the old identity.
      // The next demand gets the new scope and reloads once.
      evidence({ event: 'catalogue-cache-write-skipped', reason: 'native-builtin-changed' }, loadRoot);
      return value;
    }
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(temp, JSON.stringify({ scope, catalogue: value }), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      renameSync(temp, file);
    } catch {
      evidence({ event: 'catalogue-cache-write-skipped' }, loadRoot);
    } finally { try { if (existsSync(temp)) unlinkSync(temp); } catch { /* Optional cache cleanup. */ } }
    return value;
  }
  async function prepare(cwd: string, execution?: ReturnType<typeof executionOptions>, identity?: { threadId: string; providerThreadId?: string }, service = false, serviceMode: AuthMode = 'desktop', servicePlan: AccountPlan = 'coding-plan', serviceEntitlement?: StartEntitlement, lineage?: SessionRoute, staging?: { canonical: string; operation: string }): Promise<RuntimeSetup> {
    const operationRoot = root;
    // Identity and binding checks precede discovery, auth and writes.
    const threadId = identity?.threadId;
    if (!service && (!threadId || !threadId.trim())) throw new Error('Canonical thread identity required; attach from the original bb thread. Keep session/history files.');
    if (!service && execution?.envVars.BB_THREAD_ID !== undefined && execution.envVars.BB_THREAD_ID !== (staging?.canonical ?? threadId))
      throw new Error('Environment thread identity conflict; remove manual BB_THREAD_ID override and attach from the original bb thread.');
    try { cwd = realpathSync(cwd); } catch { throw new Error('Workspace binding path unavailable; restore original workspace directory and attach again. Keep session/history files.'); }
    const sessionDir = service ? join(root, 'services', randomUUID()) : staging ? join(root, 'fork-staging', staging.operation) : sessionDataDir(root, cwd, threadId!);
    const bindingFile = join(sessionDir, 'bb-binding.json');
    let binding: Record<string, unknown> | null;
    try { binding = existsSync(bindingFile) ? record(JSON.parse(readFileSync(bindingFile, 'utf8'))) : null; }
    catch { throw new Error('Native binding unreadable; keep binding/session/history files and ask the provider maintainer to reconcile the original native identity before attach.'); }
    if (!service && binding && binding.threadId !== threadId) throw new Error('Canonical thread binding identity conflict; keep binding/session/history files and ask the provider maintainer to reconcile the original identity.');
    if (!service && binding && binding.cwd !== resolve(cwd)) throw new Error('Workspace binding conflict; restore original cwd');
    if (!service && !lineage && identity?.providerThreadId && (!binding || binding.nativeSessionId !== identity.providerThreadId))
      throw new Error('Unknown or legacy native identity; keep binding/session/history files and ask the provider maintainer to reconcile the original native identity before attach. No migration.');
    if (!service && !identity?.providerThreadId && (binding?.nativeSessionId || binding?.creationPending))
      throw new Error('Existing native identity requires resume; no create fallback. Attach the original bb thread with its saved native ID. If creation is pending, ask the provider maintainer to reconcile it; keep binding/session/history files.');
    const d = detect(), paths = getPaths();
    if (!d.installed) throw new MissingExecutableError(resolveZCode().message);
    const sessionAuth = selectedAuth(execution?.authMode ?? serviceMode, execution?.accountPlan ?? servicePlan);
    sessionAuth.read('prepare');
    let builtinRevision: string | null = null;
    const generationRoot = join(root, 'generations', randomUUID()), logs = join(generationRoot, 'logs');
    const dataRoot = join(root, 'data');
    for (const dir of [root, dataRoot, sessionDir, logs]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const nativeStore = lineage?.store ?? (typeof binding?.store === 'string' ? binding.store : sessionDir);
    if (!service && !staging && !binding) writeFileSync(bindingFile, JSON.stringify({ threadId, cwd: resolve(cwd), nativeSessionId: null }), { encoding: 'utf8', mode: 0o600 });
    // Desktop app-server does not implement the standalone bundled fallback.
    // Select the packaged file unless a newer Desktop file passes native startup.
    const appVersion = desktopVersion(compatibilityFiles(paths)[3]!);
    const own: NodeJS.ProcessEnv = { HOME: dependencies.personalHome ?? homedir(), ELECTRON_RUN_AS_NODE: '1', ZCODE_LOG_DIR: logs,
      ...desktopBuiltinEnvironment(paths.builtin, appVersion, { ...process.env, ...execution?.envVars }, dependencies.personalHome ?? homedir()),
      ZCODE_APP_VERSION: appVersion ?? 'unknown' };
    const overlay = async () => {
      const plan = sessionAuth.accountPlan();
      const entitlement = plan === 'start-plan' ? (serviceEntitlement ?? (await services.models(undefined, sessionAuth.source(), plan) as Catalogue).entitlement) : undefined;
      return sessionAuth.overlay(`bb-${randomUUID()}`, builtinRevision!, entitlement?.modelIds);
    };
    const observer = join(root, 'observer.json');
    own.ZCODE_SESSION_DB_PATH = join(nativeStore, 'db.sqlite');
    Object.assign(own, observerEnvironment(root));
    const warnings: string[] = [];
    const launchEnv: NodeJS.ProcessEnv = { ...childEnvironment(process.env, own, execution?.envVars), ...(!service ? { BB_THREAD_ID: staging?.canonical ?? threadId } : {}) };
    const active = own.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE!;
    const candidate = desktopBuiltinCandidate(paths.builtin, active);
    launchEnv.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = candidate;
    let transientFallback = false;
    const launch = { executable: paths.executable, args: [paths.script, 'app-server', '--stdio', '--surface', 'desktop'], cwd,
      onMissingFiles: dependencies.paths ? undefined : () => { resolveZCode(true); }, env: launchEnv,
      ownership: undefined as import('./session-ownership.ts').OwnershipToken | undefined };
    const createSessionId = !service && !identity?.providerThreadId ? `sess_${randomUUID()}` : undefined;
    const nativeSessionId = identity?.providerThreadId ?? createSessionId;
    const updateBinding = (patch: Record<string, unknown>, expected?: string) => {
      const current = record(JSON.parse(readFileSync(bindingFile, 'utf8')));
      if (expected && current.nativeSessionId !== expected) return;
      const temp = bindingFile + '.' + randomUUID() + '.tmp';
      writeFileSync(temp, JSON.stringify({ ...current, ...patch }), { encoding: 'utf8', mode: 0o600 }); renameSync(temp, bindingFile);
    };
    const inputAccepted = service || staging ? undefined : (id: string) => {
      const current = record(JSON.parse(readFileSync(bindingFile, 'utf8')));
      if (current.startPending === true && current.nativeSessionId === id) updateBinding({ startPending: false, creationPending: false }, id);
    };
    const resolveStartInput = service || staging ? undefined : async (child: NativeProcess, id: string, knowledge: SessionKnowledge): Promise<boolean> => {
      const current = record(JSON.parse(readFileSync(bindingFile, 'utf8')));
      if (current.nativeSessionId !== id) throw Error('Pending first-start binding changed; reconcile before reuse');
      if (!current.startPending && !current.creationPending) return true;
      const first = knowledge.firstInput;
      if (first.phase === 'accepted') { inputAccepted!(id); return true; }
      if (first.phase === 'unsent' || first.phase === 'prepared') {
        if (first.id) knowledge.rejected(first.id);
        return false;
      }
      const commandId = string(first.id);
      let beforeRowId: number | undefined;
      for (;;) {
        const history = record(await child.request('v4/conversation/rowsRange', { sessionId: id,
          clientMode: 'desktop-continuous', limit: 200, ...(beforeRowId === undefined ? {} : { beforeRowId }) }));
        const rows = Array.isArray(history.rows) ? history.rows.map(record) : [];
        if (rows.some(row => row.kind === 'turnHeader' && row.sourceCommandId === commandId)) { knowledge.accepted(commandId); inputAccepted!(id); return true; }
        if (history.hasMore !== true) break;
        const cursor = Math.min(...rows.map(row => Number(row.rowId)));
        if (!Number.isSafeInteger(cursor) || beforeRowId !== undefined && cursor >= beforeRowId) throw Error('Pending first-start history lookup did not advance');
        beforeRowId = cursor;
      }
      const queried = record(await child.request('v4/commands/query', { commands: [{ sessionId: id, commandId }] }));
      const result = Array.isArray(queried.results) ? record(queried.results[0]) : {};
      const key = record(result.key ?? {}), fact = result.result && typeof result.result === 'object' ? record(result.result) : {};
      if (key.sessionId !== id || key.commandId !== commandId) throw Error('Pending first-start command fact identity unresolved');
      if (fact.status === 'accepted' && record(fact.result ?? {}).type === 'inputAccepted') {
        knowledge.accepted(commandId); inputAccepted!(id); return true;
      }
      if (fact.status === 'rejected') { knowledge.rejected(commandId); return false; }
      throw Error('Pending first-start input outcome unknown; reconcile native command facts before identity reuse');
    };
    const readRevision = async (child: NativeProcess): Promise<string> => {
      const end = Date.now() + 20_000;
      while (Date.now() < end) {
        for (const file of readdirSync(launchEnv.ZCODE_LOG_DIR!).filter(f => f.endsWith('.jsonl'))) for (const line of readFileSync(join(launchEnv.ZCODE_LOG_DIR!, file), 'utf8').split('\n').filter(Boolean)) {
          try {
            const event = record(JSON.parse(line)), context = record(event.context);
            // Each attempt has its own log directory; never read an earlier child's revision.
            if (typeof context.configRevision === 'string' && typeof context.providerCount === 'number') {
              const parts: unknown = JSON.parse(context.configRevision);
              if (Array.isArray(parts) && typeof parts[0] === 'string') return parts[0];
            }
          } catch { /* Partial line is not evidence. */ }
        }
        if (child.child.exitCode !== null) break;
        await delay(50);
      }
      throw new Error('Runtime builtin revision unavailable; no entitlement overlay');
    };
    sessionAuth.setNetworkEnvironment(launchEnv, appVersion ?? 'unknown');
    const claimLaunch = () => {
      if (nativeSessionId) {
        const ownership = sessionOwnership();
        if (identity?.providerThreadId && !ownership.session(nativeSessionId) && !legacySourceReleased(root, nativeSessionId))
          throw Error('Pre-protocol session ownership is unresolved. Release its original BB runtime before first attachment; keep native history. No second runtime was opened.');
        launch.ownership = ownership.claim(ownership.key(nativeStore, nativeSessionId));
        try { ownership.register(nativeSessionId, ownership.session(nativeSessionId) ?? { store: nativeStore, threadId: threadId!, cwd }); }
        catch (error) { ownership.abandon(launch.ownership); throw error; }
      }
      return launch;
    };
    return { createSessionId, start: dependencies.configure ? async create => create(claimLaunch()) : async create => {
      // Validate the actual working process, before an account overlay, session or input.
      // A failed active startup is not evidence that the active file is invalid.
      // Its bundled result is therefore never cached, even across service instances.
      const attempt = async () => {
        const child = create(claimLaunch());
        children.add(child);
        void child.closed.then(() => child.close()).then(remaining => { if (!remaining) children.delete(child); }, () => {});
        try {
          await child.request('runtime/capabilities', {});
          builtinRevision = await readRevision(child);
          return child;
        } catch (error) {
          let remaining: number;
          try { remaining = await child.close(); } catch (cleanup) { throw new AggregateError([error, cleanup], 'Builtin startup cleanup failed'); }
          evidence({ event: 'builtin-startup-cleanup', remaining, selected: launchEnv.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE }, operationRoot);
          if (remaining) throw new AggregateError([error], 'Builtin startup process group remains');
          throw error;
        }
      };
      let child: NativeProcess;
      try {
        child = await attempt();
        const bundledRevision = JSON.parse(readFileSync(paths.builtin, 'utf8')).revision;
        const actualRevision = Number(builtinRevision!.split(':')[1]);
        if (candidate !== paths.builtin && actualRevision <= bundledRevision) {
          let remaining: number;
          try { remaining = await child.close(); } catch (cleanup) { throw new AggregateError([cleanup], 'Builtin startup cleanup failed'); }
          evidence({ event: 'builtin-startup-cleanup', remaining, selected: candidate }, operationRoot);
          if (remaining) throw new AggregateError([], 'Builtin startup process group remains');
          throw Error('Active catalogue became older before native startup');
        }
      } catch (error) {
        if (candidate === paths.builtin || error instanceof AggregateError || error instanceof Error && error.message.includes('process group remains')) throw error;
        transientFallback = true;
        launchEnv.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = paths.builtin;
        // Keep native startup logs separate, without copying a configuration.
        launchEnv.ZCODE_LOG_DIR = join(logs, 'bundled'); mkdirSync(launchEnv.ZCODE_LOG_DIR, { recursive: true });
        child = await attempt();
      }
      evidence({ event: 'builtin-working-selection', revision: builtinRevision, transientFallback, selected: launchEnv.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE }, operationRoot);
      return child;
    }, validateSnapshot: dependencies.configure ? undefined : snapshot => {
      const model = record(record(record(snapshot).settings).model);
      // A fork/resume can retain another plan's current selection. Validate the
      // explicitly resolved BB choice against this process's available list;
      // catalogue discovery still uses the actual native default.
      return mapNativeModels(model.available, execution?.model ? { providerId: sessionAuth.account().id, modelId: execution.model } : model.current, sessionAuth.accountPlan());
    }, transientFallback: () => transientFallback, warnings, auth: sessionAuth, inputAccepted, resolveStartInput,
    forkHistory: binding?.forkHistory === true || Boolean(staging), knowledgeStore: service ? undefined : typeof binding?.knowledgeFile === 'string' ? binding.knowledgeFile : join(sessionDir, 'bb-session-knowledge.json'), backgroundTaskStore: service ? undefined : typeof binding?.backgroundFile === 'string' ? binding.backgroundFile : join(sessionDir, 'bb-background-tasks.json'), mentionCatalogue: service ? undefined : async side => {
      try {
        const { stdout } = await promisify(execFile)(paths.executable,
          [paths.script, '--json', side, 'list'],
          { cwd, env: launchEnv, timeout: 20_000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' });
        return JSON.parse(stdout) as unknown;
      } catch { throw Error('Native mention catalogue unavailable. Ordinary messages are still available.'); }
    }, refreshAuth: async child => {
      if (dependencies.configure) { sessionAuth.read('refresh'); return; }
      if (!builtinRevision) throw new Error('Runtime builtin revision unavailable; no auth refresh');
      await child.request('provider/updateAccountConfig', await overlay());
      evidence({ event: 'auth-overlay-refresh', source: sessionAuth.source(), route: sessionAuth.account().route, accountPlan: sessionAuth.accountPlan(), pid: child.child.pid }, operationRoot);
    }, markCreatePending: service ? undefined : () => {
      updateBinding({ threadId, cwd, nativeSessionId: createSessionId ?? null, creationPending: true, startPending: true });
    }, clearRejectedCreate: service ? undefined : () => {
      updateBinding({ nativeSessionId: null, creationPending: false, startPending: false });
    }, bindSession: service ? undefined : (nativeSessionId: string) => {
      updateBinding({ threadId, cwd: resolve(cwd), nativeSessionId, creationPending: false, startPending: true });
    }, readySession: async (child, id, knowledge) => {
      if (dependencies.configure) return; // Explicit injected offline setup.
      const ownership = sessionOwnership(), route = ownership.session(id);
      if (route) for (const pending of ownership.pending(id)) await forkOwnedSession(ownership, child, id, route, pending.id, pending.entity, true);
      if (!service && !staging) {
        const current = record(JSON.parse(readFileSync(bindingFile, 'utf8')));
        if (current.nativeSessionId === id && current.startPending) {
          await resolveStartInput!(child, id, knowledge);
        }
      }
      await waitNativeMcpReady(launchEnv.ZCODE_LOG_DIR!, child, id, value => evidence(value, operationRoot));
    }, launch, configure: async child => {
      children.add(child);
      // Stdio close alone does not establish whole-group settlement.
      void child.closed.then(() => child.close()).then(remaining => { if (!remaining) children.delete(child); }, () => {});
      evidence({ event: 'native-startup', pid: child.child.pid, bridgePid: process.pid, service, generation: child.generation, ownershipGeneration: launch.ownership?.generation, surface: 'desktop', envNames: Object.keys(own) }, operationRoot);
      if (dependencies.configure) { await dependencies.configure(child); return; }
      if (!Object.values(paths).every(existsSync)) { resolveZCode(true); throw new MissingExecutableError('ZCode files disappeared during startup. The installation path was refreshed; retry the turn.'); }
      if (!builtinRevision) await child.request('runtime/capabilities', {});
      evidence({ event: 'native-process-identity', pid: child.child.pid, nativePid: child.nativePid,
        bridgePid: process.pid, service, generation: child.generation }, operationRoot);
      builtinRevision ??= await readRevision(child);
      const revision = builtinRevision;
      await child.request('provider/updateAccountConfig', await overlay());
      evidence({ event: 'overlay-ack-only', runtimeBuiltinRevision: revision }, operationRoot);
    } };
  }
  const services: BridgeServices = {
    ownership: sessionOwnership,
    pendingStart(threadId, cwd) {
      const file = join(sessionDataDir(root, cwd, threadId), 'bb-binding.json');
      if (!existsSync(file)) return false;
      const binding = record(JSON.parse(readFileSync(file, 'utf8')));
      return binding.startPending === true || binding.creationPending === true;
    },
    async prepareStart(cwd, execution, threadId) {
      if (execution.envVars.BB_THREAD_ID !== undefined && execution.envVars.BB_THREAD_ID !== threadId) throw Error('Environment thread identity conflict');
      cwd = realpathSync(cwd);
      const sessionDir = sessionDataDir(root, cwd, threadId), file = join(sessionDir, 'bb-binding.json');
      const existing = this.boundSession!(threadId, cwd);
      const binding = existsSync(file) ? record(JSON.parse(readFileSync(file, 'utf8'))) : {};
      if (existing && (binding.startPending === true || binding.creationPending === true)) {
        const setup = await this.prepare(cwd, execution, { threadId, providerThreadId: existing });
        return { ...setup, resumeSessionId: existing, recoverCreate: true };
      }
      if (existing) {
        if (!this.releasedSession!(existing)) throw Error('Prior native runtime is not settled; no replacement');
        const temp = file + '.' + randomUUID() + '.tmp';
        writeFileSync(temp, JSON.stringify({ threadId, cwd, nativeSessionId: null,
          knowledgeFile: join(sessionDir, `knowledge-${randomUUID()}.json`), backgroundFile: join(sessionDir, `background-${randomUUID()}.json`) }), { encoding: 'utf8', mode: 0o600 }); renameSync(temp, file);
      }
      return this.prepare(cwd, execution, { threadId });
    },
    boundSession(threadId, cwd) {
      const file = join(sessionDataDir(root, cwd, threadId), 'bb-binding.json');
      if (!existsSync(file)) return;
      const binding = record(JSON.parse(readFileSync(file, 'utf8')));
      if (binding.threadId !== threadId || binding.cwd !== realpathSync(cwd)) throw Error('Canonical binding conflict');
      return typeof binding.nativeSessionId === 'string' ? binding.nativeSessionId : undefined;
    },
    releasedSession(id) {
      const ownership = sessionOwnership(), route = ownership.session(id);
      if (!route) return legacySourceReleased(root, id);
      const owner = ownership.owner(ownership.key(route.store, id));
      return owner?.phase === 'released' || owner?.phase === 'settled' && owner.pgid !== undefined && classifyOwnedGroup(owner.pgid) === 'absent';
    },
    async prepareFork(cwd, execution, identity) {
      const ownership = sessionOwnership(), operation = record(ownership.operation(identity.operation)), route = ownership.session(identity.providerThreadId);
      cwd = realpathSync(cwd);
      if (operation.phase !== 'released' || operation.child !== identity.providerThreadId || !route || route.cwd !== cwd) throw Error('Fork handoff/lineage unresolved');
      const staging = identity.threadId !== identity.canonical;
      if (staging) {
        const stage = record(ownership.operation(`stage:${identity.threadId}`));
        if (stage.operation !== identity.operation || stage.canonical !== identity.canonical || stage.cleanupRequested) throw Error('Staging identity unavailable or discarded');
      } else {
        const sessionDir = sessionDataDir(root, cwd, identity.threadId); mkdirSync(sessionDir, { recursive: true });
        const file = join(sessionDir, 'bb-binding.json'), temp = file + '.' + randomUUID() + '.tmp';
        writeFileSync(temp, JSON.stringify({ threadId: identity.threadId, cwd, nativeSessionId: identity.providerThreadId, store: route.store,
          knowledgeFile: join(sessionDir, `knowledge-${identity.providerThreadId}.json`), backgroundFile: join(sessionDir, `background-${identity.providerThreadId}.json`), forkHistory: true }), { encoding: 'utf8', mode: 0o600 });
        renameSync(temp, file);
      }
      ownership.context(identity.providerThreadId, identity.canonical);
      return prepare(cwd, execution, { threadId: identity.threadId, providerThreadId: identity.providerThreadId }, false,
        execution.authMode, execution.accountPlan, undefined, route, staging ? { canonical: identity.canonical, operation: identity.operation } : undefined);
    },
    async prepareIssuer(execution, source) {
      const route = sessionOwnership().session(source);
      if (!route) throw Error('Verified source lineage unavailable; no cold fallback');
      const issuerExecution = { ...execution, envVars: { ...execution.envVars, BB_THREAD_ID: route.threadId } };
      return prepare(route.cwd, issuerExecution, { threadId: route.threadId, providerThreadId: source }, false, execution.authMode, execution.accountPlan, undefined, route);
    },
    compatibility,
    compatibilityWarning() {
      try { return compatibility().message; }
      catch { return null; }
    },
    pluginUpdateWarning: candidate => pluginUpdateNotice(candidate),
    claimDiagnostic: (threadId, code) => claimNotice(root, diagnosticNoticeName(threadId, code), code),
    observe: evidence,
    memoryEnabled: () => desktopMemoryEnabled(dependencies.personalHome),
    prepare,
    invalidateCatalogue() { catalogueEpoch++; catalogues.clear(); balanceLoading = undefined; for (const name of ['catalogue-v3-start-plan.json', 'catalogue-v3-coding-plan.json', 'discovery-balance.json']) try { unlinkSync(join(root, name)); } catch { /* optional cache */ } },
    startGuidance() {
      if (!checkStartPromotions()) return null;
      try {
        const scope = discoveryScope(cacheScope(detect(), 'desktop', 'start-plan'));
        const b = peekDiscovery(root, 'balance', scope, decodeStartBalance);
        if (!b || b.granted || b.entitlement) return null;
        const p = peekDiscovery(root, 'claim-offer', offerScope(), startOffer);
        return p ? startClaimGuidance(p) : null;
      } catch { return null; }
    },
    async health(mode, plan) {
      let selection: Record<string, unknown> = {};
      const file = join(root, 'account-selection.json');
      if (existsSync(file)) selection = record(JSON.parse(readFileSync(file, 'utf8')));
      mode = authMode(mode ?? selection.authMode); plan = 'coding-plan';
      const d = detect(), paths = getPaths(); let status: 'not_installed' | 'ready' | 'unauthenticated' | 'unknown' = !d.installed ? 'not_installed' : 'ready';
      let message = status === 'ready' ? `Ready. ZCode: ${paths.script.replace('/Contents/Resources/glm/zcode.cjs', '')}.` : resolveZCode().bundle ? 'ZCode Desktop installation incomplete: repair or reinstall ZCode Desktop.' : resolveZCode().message;
      if (status === 'ready') try {
        try { selectedAuth(mode, plan).read('health'); } catch (error) {
          if (mode !== 'desktop' || error instanceof SharedCredentialError) throw error;
          try { selectedAuth('desktop', 'start-plan').read('health'); } catch { throw error; }
          plan = 'start-plan';
        }
      } catch (e) {
        status = e instanceof AuthError && ['unauthenticated', 'missing-key'].includes(e.kind) ? 'unauthenticated' : 'unknown';
        message = mode === 'coding-plan-key' ? 'Explicit Coding Plan key unavailable or unreadable in protected plugin settings; no automatic sign-in fallback.' : status === 'unauthenticated' ? signInHint(paths) : e instanceof AuthError ? e.message : 'Desktop sign-in store unreadable or unsupported.';
      }
      const context = d.installed ? compatibility().message : null;
      if (context) message += ' ' + context;
      return providerHealthResultSchema.parse({ supported: true, health: { accountEmail: null, canInstall: false, canUpdate: false, installedVersion: d.version, loginCommand: null, minimumSupportedVersion: null, planLabel: mode === 'desktop' ? `Desktop ${nativeAccount(plan).label}` : 'Explicit Coding Plan key / gateway', status, statusMessage: message } });
    },
    async installation() {
      const d = detect(), paths = getPaths();
      return providerInstallationStatusSchema.parse({ currentVersion: d.version, executableName: 'zcode', executablePath: d.installed ? paths.script : null, installAction: null, installSource: d.installed ? 'external' : 'notInstalled', installed: d.installed, latestVersion: null, minimumSupportedVersion: null, needsUpdate: false, npmGlobalPackageVersion: null, npmPackageName: null, versionUnsupported: false });
    },
    async models(_cwd, mode = 'desktop', plan = 'coding-plan') {
      if (stopped) throw new Error('Native services closed');
      // Unknown versions run; the actual catalogue/protocol still validates.
      const d = detect();
      if (!d.installed) throw new MissingExecutableError(resolveZCode().message);
      // Authentication is fresh even for an in-memory public catalogue hit.
      selectedAuth(mode, plan).read('catalogue-ready');
      // Recheck demand-cached availability even when the native catalogue is warm.
      const entitlement = plan === 'start-plan' ? (await balance()).entitlement : undefined;
      if (plan === 'start-plan' && !entitlement) throw Error('Start Plan has no entitled native models (missing, expired or exhausted plan).');
      const scope = persistentCatalogue ? cacheScope(d, mode, plan) : JSON.stringify({ mode, plan, credentials: fileIdentity(mode === 'desktop' ? [auth.path] : explicitKeyPath ? [explicitKeyPath] : []) });
      const key = `${mode}/${plan}`;
      let entry = catalogues.get(key);
      if (!entry || entry.scope !== scope) { entry = { scope }; catalogues.set(key, entry); }
      if (entry.catalogue?.entitlement && (entry.catalogue.entitlement.validUntil <= Date.now() ||
          JSON.stringify(entry.catalogue.entitlement.modelIds) !== JSON.stringify(entitlement?.modelIds))) {
        entry.catalogue = undefined;
        try { unlinkSync(join(root, 'catalogue-v3-start-plan.json')); } catch { /* optional public cache */ }
      }
      if (entry.catalogue) { evidence({ event: 'catalogue-cache-hit', plan }); return structuredClone(entry.catalogue); }
      if (!entry.loading) {
        const epoch = catalogueEpoch, loadRoot = root, currentEntry = entry;
        const promise = (!persistentCatalogue ? loadCatalogue(loadRoot, mode, plan) : cachedCatalogue(loadRoot, scope, epoch, mode, plan)).then(value => {
          if (stopped || epoch !== catalogueEpoch || catalogues.get(key) !== currentEntry) throw new Error('Catalogue root changed or services closed; retry on current root');
          // A persisted Start catalogue cannot restore a removed grant/model.
          if (entitlement && JSON.stringify(value.entitlement?.modelIds) !== JSON.stringify(entitlement.modelIds)) {
            try { unlinkSync(join(root, 'catalogue-v3-start-plan.json')); } catch { /* optional public cache */ }
            return loadCatalogue(loadRoot, mode, plan).then(fresh => { if (!fresh.transientFallback) currentEntry.catalogue = fresh; return fresh; });
          }
          if (!value.transientFallback) currentEntry.catalogue = value;
          return value;
        }).finally(() => { if (currentEntry.loading === promise) currentEntry.loading = undefined; });
        entry.loading = promise;
        catalogueLoads.add(promise);
        void promise.then(() => catalogueLoads.delete(promise), () => catalogueLoads.delete(promise));
      }
      return structuredClone(await entry.loading);
    },
    async catalogue(cwd, mode = 'desktop') {
      const models: ReturnType<typeof mapNativeModels> = [];
      const errors: unknown[] = [];
      try { models.push(...(await services.models(cwd, mode, 'coding-plan') as Catalogue).models); } catch (e) { if (e instanceof SharedCredentialError) throw e; errors.push(e); }
      if (mode === 'desktop') try {
        const snapshot = await balance();
        if (!snapshot.entitlement) {
          if (!snapshot.granted && checkStartPromotions()) try { await offer(); } catch { evidence({ event: 'start-offer-unavailable' }); }
          if (models.length) return { models };
          throw errors[0] ?? Error('No available ZCode models. Check Desktop sign-in.');
        }
        const start = await services.models(cwd, mode, 'start-plan') as Catalogue;
        models.push(...start.models.map(m => ({ ...m, id: startModelId(m.model), model: startModelId(m.model),
          displayName: `${m.displayName} · Start Plan`, isDefault: models.length ? false : m.isDefault })));
      } catch (e) { errors.push(e); evidence({ event: 'start-catalogue-unavailable' }); }
      if (!models.length) throw errors[0] ?? Error('No available ZCode models. Check Desktop sign-in.');
      return { models };
    },
    async usage() {
      if (!detect().installed) return { supported: true, usage: { status: 'not_installed' } };
      let usage: StartBalance['usage'];
      try { usage = (await balance()).usage; }
      catch (e) { usage = e instanceof AuthError && e.kind === 'unauthenticated' ? { status: 'unauthenticated' }
        : { status: 'error', accountEmail: null, planLabel: 'Start Plan', message: 'Start Plan balance unavailable; check Desktop sign-in and retry refresh. Coding Plan is separate.' }; }
      return providerUsageResultSchema.parse({ supported: true, usage });
    },
    async validateSelection(model, reasoning, mode = 'desktop', plan = 'coding-plan') {
      const available = record(await services.models(undefined, mode, plan)).models as ReturnType<typeof mapNativeModels>;
      const selected = model ? available.find(m => m.model === model) : available.find(m => m.isDefault);
      const effort = reasoning || selected?.defaultReasoningEffort;
      if (!selected || !effort || !selected.supportedReasoningEfforts.some(e => e.reasoningEffort === effort)) throw new Error('Selected model/reasoning unavailable; models with a default reasoning level unsupported by bb SDK cannot be used. No fallback');
      return { model: selected.model, reasoning: effort };
    },
  };
  async function loadCatalogue(loadRoot: string, mode: AuthMode = 'desktop', plan: AccountPlan = 'coding-plan'): Promise<Catalogue> {
      const cwd = join(loadRoot, 'catalogue-scratch'); mkdirSync(cwd, { recursive: true, mode: 0o700 });
      const paths = getPaths();
      let entitlement: StartEntitlement | undefined;
      if (plan === 'start-plan') {
        entitlement = (await balance()).entitlement;
        if (!entitlement) throw Error('Start Plan has no entitled native models (missing, expired or exhausted plan).');
      }
      const setup = await prepare(cwd, undefined, undefined, true, mode, plan, entitlement);
      const launch = setup.launch;
      const create = (launch: RuntimeSetup['launch']) => new NativeProcess(launch, 1, null, m => {
        if (m.method === 'session/requestRuntimePreferences') child.write({ jsonrpc: '2.0', id: m.id, result: runtimePreferences });
        else if (m.method === 'interaction/requestProviderRuntimeHeaders') child.write({ jsonrpc: '2.0', id: m.id, result: { headersApplied: false, errorMessage: 'Catalogue service cannot infer' } });
      }, () => {});
      const child = setup.start ? await setup.start(create) : create(launch);
      let primary: unknown;
      try {
        await setup.configure(child);
        const snapshot = record(await child.request('session/create', { workspace: { workspacePath: cwd, workspaceKey: cwd }, mode: 'yolo', persistence: 'deferred', titleGenerationEnabled: false }));
        const model = record(record(snapshot.settings).model);
        const models = mapNativeModels(model.available, model.current, plan);
        evidence({ event: 'actual-catalogue', models, nativeDefault: model.current, source: 'session/create', plan }, loadRoot); return { models, ...(entitlement ? { entitlement } : {}), ...(setup.transientFallback?.() ? { transientFallback: true as const } : {}) };
      } catch (e) { primary = e; throw e; }
      finally {
        try {
          const remaining = await child.close(); evidence({ event: 'catalogue-cleanup', pid: child.child.pid, remaining, diagnostics: child.cleanupDiagnostics }, loadRoot);
          if (remaining) throw new Error('Catalogue process group remains');
        } catch (cleanup) {
          evidence({ event: 'catalogue-cleanup-error', primaryError: primary !== undefined, diagnostics: child.cleanupDiagnostics }, loadRoot);
          if (primary !== undefined) throw new AggregateError([primary, cleanup], 'Catalogue read and cleanup failed');
          throw cleanup;
        }
      }
  }
  return { services, setSecretRoot(path: string) { explicitKeyPath = join(resolve(path), 'backupKey'); }, setRoot(path: string) { const next = resolve(path); configureZCodeLocation(next, evidence); if (next !== root) { root = next; catalogueEpoch++; catalogues.clear(); balanceLoading = undefined; }
    // Maintenance starts only after bb supplies this installation's owned data root.
    scheduleDataMaintenance(root);
    maintenanceTimer ??= setInterval(() => scheduleDataMaintenance(root), 24 * 60 * 60 * 1000);
    maintenanceTimer.unref();
  }, root: () => root, metadata: () => ({ reads: auth.reads, freshReadGeneration: auth.generation }),
    async close() { clearInterval(maintenanceTimer); stopped = true; catalogueEpoch++; catalogues.clear(); await Promise.allSettled([...catalogueLoads, ...(balanceLoading ? [balanceLoading.promise] : [])]); const results = await Promise.all([...children].map(child => child.close())); if (results.some(Boolean)) throw new Error('Owned service process remains'); await ownership?.close(); } };
}
