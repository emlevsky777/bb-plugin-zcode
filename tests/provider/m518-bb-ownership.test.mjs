import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import ts from 'typescript';

const base='/Applications/bb.app/Contents/Resources/app.asar.unpacked/node_modules/bb-app/host-daemon/dist/';
const bytes=readFileSync(base+'start-host-daemon.js.map','utf8');
const map=JSON.parse(bytes);
function sourceFile(suffix) {
  const index=map.sources.findIndex(s=>s.endsWith(suffix));assert.ok(index>=0,suffix);
  return ts.createSourceFile(suffix,map.sourcesContent[index],ts.ScriptTarget.Latest,true);
}
function nodeNamed(file,name) {
  let found; const visit=n=>{if(n.name?.getText(file)===name)found=n;ts.forEachChild(n,visit);};
  visit(file);assert.ok(found,name);return found;
}
function javascript(code) {return ts.transpileModule(code,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;}
const runtime=sourceFile('agent-runtime/src/runtime.ts');
const manager=sourceFile('agent-runtime/src/runtime-provider-process.ts');

test('M518 installed BB process key separates skill catalogues and does not carry source ownership',()=>{
  const keySource=sourceFile('agent-runtime/src/bridge-launch-process-key.ts');
  const key=new Function('path','createHash','bridgeLaunchProcessKey','skillRoots',
    javascript([
      nodeNamed(keySource,'providerProcessKey').getText(keySource).replace(/^export /u,''),
      ...['assertAbsoluteSkillRoots','resolveProviderProcessKey'].map(name=>nodeNamed(runtime,name).getText(runtime)),
    ].join('\n'))+';return resolveProviderProcessKey;')(path,createHash,x=>x.artifact,[]);
  const base={providerId:'own-zcode',bridgeLaunch:{artifact:'same-installed-build'}};
  const root={id:'project',path:'/fixture/workspace/.bb/skills',skills:[{name:'a',description:'before'}]};
  const before=key({...base,skillRoots:[root]});
  const after=key({...base,skillRoots:[{...root,skills:[{name:'a',description:'after'}]}]});
  assert.notEqual(before,after);
  const start=nodeNamed(runtime,'startThread');
  const body=start.getText(runtime);
  assert.match(body,/processKey = resolveProviderProcessKey\(\{\s*bridgeLaunch,\s*providerId,\s*skillRoots: sessionSkillRoots,/u);
  assert.match(body,/requireProviderProcess\(\{\s*processKey,\s*providerId,/u);
  assert.match(body,/sourceProviderThreadId: fork\.sourceProviderThreadId/u);
  // The selected process is determined before building thread/fork, rather
  // than resolved through the source's existing provider identity registry.
  assert.ok(body.indexOf('requireProviderProcess')<body.indexOf('sourceProviderThreadId: fork.sourceProviderThreadId'));
});

test('M518 installed BB retains bridges with other skill roots and old builds with active source threads',async()=>{
  const method=nodeNamed(manager,'retireStaleBridgeProcesses').getText(manager).replace(/^private /u,'');
  const Klass=new Function('bridgeLaunchProcessKey',javascript('class Probe {'+method+'}')+';return Probe;')(x=>x.artifact);
  const owner=new Klass(),retired=[];
  owner.currentProcessKeyByProviderId=new Map();
  owner.processes=new Map([
    ['old-skills',{providerId:'own-zcode',bridgeLaunchKey:'current',identity:{threadIds:new Set(['source'])}}],
    ['old-build',{providerId:'own-zcode',bridgeLaunchKey:'old',identity:{threadIds:new Set(['other-source'])}}],
    ['idle-old-build',{providerId:'own-zcode',bridgeLaunchKey:'old',identity:{threadIds:new Set()}}],
  ]);
  owner.shutdownProvider=async args=>retired.push(args.processKey);
  await owner.retireStaleBridgeProcesses({processKey:'new-skills',providerId:'own-zcode',bridgeLaunch:{artifact:'current'}});
  assert.deepEqual(retired,['idle-old-build']);
  assert.equal(owner.currentProcessKeyByProviderId.get('own-zcode'),'new-skills');
});
