import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';

const worker=fileURLToPath(new URL('./lock-worker.mjs',import.meta.url));
const start=dir=>spawn(process.execPath,['--no-warnings',worker,dir],{stdio:['ignore','pipe','pipe']});
const result=async child=>{
  let stdout='',stderr='';
  child.stdout.on('data',data=>stdout+=data);
  child.stderr.on('data',data=>stderr+=data);
  const [code,signal]=await once(child,'exit');
  return {code,signal,stdout,stderr};
};
const ready=async child=>{
  let stderr='';
  child.stderr.on('data',data=>stderr+=data);
  const event=await Promise.race([
    once(child.stdout,'data').then(([data])=>String(data)),
    once(child,'exit').then(([code])=>{throw Error(`worker exited ${code}: ${stderr}`);})
  ]);
  assert.match(event,/ready/);
};

test('exclusive lock survives contention, releases after crash, and ignores reused PID',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'agent-collab-lock-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  // This process is alive but is not a listener, reproducing a reused PID.
  writeFileSync(join(dir,'service.lock'),String(process.pid));
  const first=start(dir);
  t.after(()=>first.kill('SIGKILL'));
  await ready(first);
  assert.equal(readFileSync(join(dir,'service.lock'),'utf8'),String(first.pid));
  const competitors=Array.from({length:8},()=>result(start(dir)));
  for(const outcome of await Promise.all(competitors)){
    assert.equal(outcome.code,1);
    assert.match(outcome.stderr,/协作服务已在运行/);
  }
  first.kill('SIGKILL');
  await once(first,'exit');
  const next=start(dir);
  t.after(()=>next.kill('SIGKILL'));
  await ready(next);
  assert.equal(readFileSync(join(dir,'service.lock'),'utf8'),String(next.pid));
  next.kill('SIGTERM');
  await once(next,'exit');
});

test('an active legacy listener is not displaced',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'agent-collab-legacy-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const script=join(dir,'cli.mjs');
  writeFileSync(script,"console.log('ready'); setInterval(()=>{},1000);\n");
  const legacy=spawn(process.execPath,[script,'start'],{stdio:['ignore','pipe','pipe']});
  t.after(()=>legacy.kill('SIGKILL'));
  await ready(legacy);
  writeFileSync(join(dir,'service.lock'),String(legacy.pid));
  const attempt=await result(start(dir));
  assert.equal(attempt.code,1);
  assert.match(attempt.stderr,/协作服务已在运行/);
  assert.equal(readFileSync(join(dir,'service.lock'),'utf8'),String(legacy.pid));
  legacy.kill('SIGTERM');
  await once(legacy,'exit');
});

test('simultaneous starts have exactly one winner and cleanup preserves another PID',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'agent-collab-race-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const children=Array.from({length:8},()=>start(dir));
  t.after(()=>children.forEach(child=>child.kill('SIGKILL')));
  const outcomes=await Promise.all(children.map(child=>new Promise(resolve=>{
    let stderr='';
    child.stderr.on('data',data=>stderr+=data);
    child.stdout.once('data',()=>resolve({child,ready:true}));
    child.once('exit',code=>resolve({child,code,stderr}));
  })));
  const winners=outcomes.filter(outcome=>outcome.ready);
  assert.equal(winners.length,1);
  for(const outcome of outcomes.filter(outcome=>!outcome.ready)){
    assert.equal(outcome.code,1);
    assert.match(outcome.stderr,/协作服务已在运行/);
  }
  const winner=winners[0].child;
  writeFileSync(join(dir,'service.lock'),'12345');
  winner.kill('SIGTERM');
  await once(winner,'exit');
  assert.equal(readFileSync(join(dir,'service.lock'),'utf8'),'12345');
});
