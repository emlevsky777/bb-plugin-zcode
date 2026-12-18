import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,readdirSync,existsSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {api} from './helpers.mjs';

test('real Desktop app-server selects one valid catalogue for models and launch without shared-file repair',async()=>{
  const script='/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs';
  const reviewedRuntimes = [
    'cef22d5b7c8fd5dcc068a6638fe1c588b07c65a1e84b75565d5b221569357c9b', // Desktop 4.2.0
    '9241ffb15cec3daeea518936fe6ce9d64fb9963b51b9c6c9f006a3773eeb0f31', // Desktop 4.2.1
  ];
  assert.ok(reviewedRuntimes.includes(createHash('sha256').update(readFileSync(script)).digest('hex')),
    'Review the installed catalogue behavior against the new runtime');
  const bundled='/Applications/ZCode.app/Contents/Resources/config/provider/zcode-builtin.json';
  const release=JSON.parse(readFileSync(bundled,'utf8'));
  const desktopVersion=execFileSync('/usr/bin/plutil',['-extract','CFBundleShortVersionString','raw','/Applications/ZCode.app/Contents/Info.plist'],{encoding:'utf8'}).trim();
  const revision=release.revision;
  const cases=[['newer',{...release,revision:revision+1},revision+1],['older',{...release,revision:revision-1},revision],['absent',null,revision],['invalid',{},revision],
    ['invalid-provider',{...release,revision:revision+3,config:{...release.config,providerConfigRules:{bad:true}}},revision],
    ['invalid-model',{...release,revision:revision+4,config:{...release.config,modelConfigRules:null}},revision]];
  for(const [name,value,expected] of cases){
    const home=mkdtempSync('/tmp/zcode-builtin-');
    const put=(file,data)=>{mkdirSync(dirname(file),{recursive:true});writeFileSync(file,JSON.stringify(data));};
    const active=api.desktopBuiltinPath(bundled,desktopVersion,{},home);
    const dev=api.desktopBuiltinPath(bundled,'0.0.0-dev',{},home);
    put(dev,{...release,revision:revision+2});if(value!==null)put(active,value);
    const before=existsSync(active)?readFileSync(active,'utf8'):null;
    const auth=new api.ReadOnlyAuth(join(home,'credentials.json'));auth.read=()=>({apiKey:'SYNTHETIC_ONLY',generation:1});
    const runtime=api.createNativeServices(join(home,'service'),{auth,personalHome:home,paths:{
      executable:'/Applications/ZCode.app/Contents/Frameworks/ZCode Helper.app/Contents/MacOS/ZCode Helper',
      script,builtin:bundled},
      discovery:()=>({installed:true,supported:true,sha256:'synthetic-auth-only',version:'0.18.4'})});
    try {
      const models=await runtime.services.models();assert.ok(models.models.length>0,name);
      const setup=await runtime.services.prepare(home,undefined,{threadId:'catalogue-'+name});
      const child=await setup.start(launch=>new api.NativeProcess(launch,1,null,()=>{},()=>{},20000));
      assert.equal(setup.launch.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE,expected===revision+1?active:bundled,name);
      try {
        await child.request('runtime/capabilities',{});
        const logs=setup.launch.env.ZCODE_LOG_DIR;
        const revisions=readdirSync(logs).filter(f=>f.endsWith('.jsonl')).flatMap(f=>readFileSync(join(logs,f),'utf8').split('\n').flatMap(line=>{try{return [JSON.parse(line).context?.configRevision].filter(v=>typeof v==='string');}catch{return [];}}));
        assert.ok(revisions.some(v=>v.includes(`zcode-builtin:${expected}:`)),name+': '+revisions);
      }finally{assert.equal(await child.close(),0);}
      const evidence=readFileSync(join(home,'service/service-evidence.ndjson'),'utf8').trim().split('\n').map(JSON.parse);
      assert.ok(evidence.filter(e=>e.event==='builtin-startup-cleanup').every(e=>e.remaining===0));
      assert.equal(existsSync(active)?readFileSync(active,'utf8'):null,before,'shared active remains unchanged');
      assert.equal(JSON.parse(readFileSync(dev,'utf8')).revision,revision+2);
    }finally{await runtime.close();rmSync(home,{recursive:true});}
  }
});
