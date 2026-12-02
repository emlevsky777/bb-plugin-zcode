import { SessionOwnership } from '../../src/session-ownership.ts';
import { NativeProcess } from '../../src/process.ts';
import { resolve } from 'node:path';
const ownership = new SessionOwnership(process.argv[2]);
const children = new Map();
const key = process.argv[4] ?? 'fixture-source';
await ownership.listen(async (key, operation) => {
  if (operation.type !== 'fork') throw Error('unsupported fixture operation');
  const saved = ownership.operation(operation.id);
  if (saved) return saved;
  const result = { id: operation.id, child: 'fixture-child', issuer: process.pid, key };
  ownership.saveOperation(operation.id, result);
  return result;
});
process.on('message', async request => {
  try {
    let result;
    if (request.type === 'claim') result = ownership.claim(key);
    if (request.type === 'owner') result = ownership.owner(key);
    if (request.type === 'settlement') result = ownership.operation(`settled:${key}:${request.generation}`);
    if (request.type === 'abandon') result = ownership.abandon(request.token);
    if (request.type === 'route') result = await ownership.route(key, { type: 'fork', id: request.operation });
    if (request.type === 'spawn') {
      const child = new NativeProcess({ executable: process.execPath,
        args: ['-e', `require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);process.stdout.write(JSON.stringify({id:m.id,result:{}})+'\\n')});process.stdin.on('end',()=>setTimeout(()=>process.exit(),500));`], cwd: process.cwd(), env: process.env, ownership: request.token },
      1, null, () => {}, () => {}, 60000, () => {});
      children.set(request.token.generation, child);
      // Real supervisor/native handshake; fake native understands capabilities.
      await child.request('runtime/capabilities', {});
      result = { pgid: child.child.pid, nativePid: child.nativePid };
    }
    if (request.type === 'release') result = await children.get(request.token.generation).close();
    if (request.type === 'close') {
      for (const child of children.values()) await child.close();
      await ownership.close(); process.send({ id: request.id, result: true }, () => process.exit()); return;
    }
    process.send({ id: request.id, result });
  } catch (error) { process.send({ id: request.id, error: String(error) }); }
});
process.send({ ready: true, skillRootKey: process.argv[3] });
