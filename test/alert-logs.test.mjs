import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {collectLogs,collectPools} from '../lib/alert-logs.mjs';

const path=fileURLToPath(new URL('../lib/alert-journal.py',import.meta.url));
const revision='b'.repeat(40),digest='sha256:'+'3'.repeat(64),alert={created:Date.now(),rule:'untrusted'};
const state={IKIGEN_RELEASE:revision,IKIGEN_IMAGE_REGISTRY:'registry',image_digests:{api:digest}};
const config={host:'192.0.2.3',key:'/example/key',enabled:true};
function project(entries){
  const input=JSON.stringify({entries,state});
  const script="import runpy,sys,json; m=runpy.run_path(sys.argv[1]); d=json.load(sys.stdin); print(json.dumps(m['summarize'](map(json.dumps,d['entries']),d['state'])))";
  return JSON.parse(execFileSync('python3',['-I','-B','-c',script,path],{input,encoding:'utf8'}));
}
const record=(msg,fields={},extra={})=>({CONTAINER_NAME:'ikigen-cn-production-api-blue-1',IMAGE_NAME:'registry/ikigen-api@'+digest,
  MESSAGE:JSON.stringify({runtime_env_id:'cn-production',msg,user_id:'private',path:'/private',...fields}),...extra});
const readSample=([current,versions])=>async(_,end)=>JSON.stringify({end,current,versions,previous:{}});
test('remote projection checks the environment, counts fixed errors, drops business data and binds the image',async()=>{
  const sample=project([record('http request',{status:503}),record('model HTTP attempt failed',{http_status:429}),
    record('database connection wait',{level:'ERROR'}),record('worker lease lost',{runtime_env_id:'alpha'}),
    record('arbitrary private payload'),record('worker lease lost',{}, {CONTAINER_NAME:'other'})]);
  assert.deepEqual(sample,[{seen:6,valid:4,api:4,http:1,server:1,model:1,modelLimited:1,errors:1,pool:1},[revision]]);
  const result=await collectLogs(alert,config,{read:readSample(sample)});
  assert.equal(result.revision,revision);
  assert.match(result.rows[0].value,/HTTP 5xx 1/);
  assert.match(result.rows[1].value,/无法判断/);
  assert.doesNotMatch(JSON.stringify(result),/private|alpha|payload|other|registry/);
});
test('a digest mismatch or malformed response cannot identify a deployment or inject text',async()=>{
  const mixed=project([record('http request'),record('untrusted',{}, {IMAGE_NAME:'other/ikigen-api@'+digest})]);
  assert.equal((await collectLogs(alert,config,{read:readSample(mixed)})).revision,'mixed');
  for(const read of [async()=>{throw Error('secret')},readSample([{valid:1,api:1,seen:1,model:'secret'},[revision]]),async()=>'not json']){
    const result=await collectLogs(alert,config,{read});
    assert.equal(result.revision,undefined);
    assert.doesNotMatch(JSON.stringify(result),/secret/);
    assert.match(result.rows[0].value,/无法核验/);
  }
});
test('invalid destination, stale timestamps and aborted inspection do not invoke ssh',async()=>{
  let calls=0;
  const read=async()=>{calls++;throw Error();};
  for(const invalid of [undefined,{...config,enabled:false},{...config,host:'-oProxyCommand=cmd'},{...config,key:'relative'}])
    await collectLogs(alert,invalid,{read});
  await collectLogs({created:Date.now()-1900000},config,{read});
  await assert.rejects(collectLogs(alert,config,{read,signal:AbortSignal.abort()}),{name:'AbortError'});
  assert.equal(calls,0);
});

test('pool inspection exposes numeric limits only, separate from live utilization',async()=>{
  const mock={counts:{api:2,worker:3,video:1,scheduler:1},app:[20,5],batch:[10,0],clients:1000,password:'private'};
  const read=async(c,time,signal,pool)=>{assert.equal(pool,true);return JSON.stringify(mock);};
  const [row]=await collectPools(alert,config,{read});
  assert.match(row.value,/20\+5/);assert.doesNotMatch(row.value,/private/);
  mock.app=['private',2];
  const [gap]=await collectPools(alert,config,{read});
  assert.match(gap.value,/未能核实/);assert.doesNotMatch(gap.value,/private/);
});
