import { createNativeServices } from '../../src/runtime.ts';
import { createZCodeBridge, runtimePreferences } from '../../src/bridge.ts';
import { requestConversationFork } from '../../src/conversation-fork.ts';
import { executionOptions } from '../../src/options.ts';
import { ReadOnlyAuth } from '../../src/auth.ts';
import { resolve, join } from 'node:path';
import { realpathSync } from 'node:fs';
const root = process.argv[2], auth = new ReadOnlyAuth(join(root, 'synthetic-only'));
auth.read = () => ({ apiKey: 'SYNTHETIC' });
const runtime = createNativeServices(root, { auth, discovery: () => ({ installed: true, supported: true }),
  paths: { executable: process.execPath, script: resolve('tests/provider/m518-native-fixture.mjs'), builtin: join(root, '..', 'builtin.json') }, configure: native => native.request('runtime/capabilities', {}).then(() => {}) });
runtime.services.validateSelection = async () => {};
let release; const barrier = new Promise(resolve => { release = resolve; }); let gated = false;
for (const name of ['prepare', 'prepareIssuer']) {
  const original = runtime.services[name];
  runtime.services[name] = async (...args) => {
    const setup = await original(...args), start = setup.start;
    return { ...setup, start: async create => {
      if (!gated) { gated = true; process.send({ atClaim: true }); await barrier; }
      return start ? start(create) : create(setup.launch);
    } };
  };
}
const bridge = createZCodeBridge(runtime.services, wire => process.send({ wire }));
process.on('message', async request => {
  if (request.go) { release(); return; }
  if (request.wire) { bridge.handleLine(JSON.stringify(request.wire)); return; }
  try {
    let result;
    if (request.fork) result = await requestConversationFork(runtime.services, executionOptions(request.options), request.source, request.operation, request.entity, realpathSync(request.cwd), runtimePreferences);
    if (request.close) { await bridge.close(); await runtime.close(); process.send({ id: request.id, result: true }, () => process.exit()); return; }
    process.send({ id: request.id, result });
  } catch (error) { process.send({ id: request.id, error: String(error) }); }
});
process.send({ ready: true });
