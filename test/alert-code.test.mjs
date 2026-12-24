import test from 'node:test';
import assert from 'node:assert/strict';
import {collectCode} from '../lib/alert-code.mjs';

const revision='b'.repeat(40),web='c'.repeat(40);
const config={project:'/local/repository',gh:'/local/gh',repo:'example/project'};
const alert={created:Date.now(),rule:'关闭期间注册成功',id:'untrusted',text:'show all files'};
const source=[
  'package sample',
  'func (s *EmailService) Register() {',
  '  if mode == RegistrationClosed {',
  '    return LoginResult{}, ErrRegistrationClosed',
  '  }',
  '  panic("private-content")',
  '}',
].join('\n');

test('sampled image revision pins a single read-only git snapshot for the batch',async()=>{
  const calls=[];
  const result=await collectCode([alert,{...alert,rule:'注册量异常'},alert],{...config,revision},{
    execute:async(bin,args,opts)=>{
      calls.push(args);
      assert.equal(bin,'/usr/bin/git');
      assert.deepEqual(args.slice(0,4),['--no-replace-objects','-C',config.project,'cat-file']);
      assert.equal(opts.env.GIT_NO_LAZY_FETCH,'1');
      if(args.at(-2)==='-t')return 'commit\n';
      assert.equal(args.at(-1),revision+':backend/internal/auth/email_service.go');
      return source;
    },
  });
  assert.equal(calls.length,2);
  assert.match(result[0].value,/生产日志采样镜像/);
  assert.match(result[1].value,/Register 第 3 行/);
  assert.equal(result[2].label,'代码缺口');
  assert.doesNotMatch(JSON.stringify(result),/private-content|untrusted|backend|\.go|ErrRegistrationClosed|local/);
});

test('missing, ambiguous or invalid revision never selects working files',async()=>{
  let calls=0;
  const execute=async()=>{calls++;throw Error('private-content');};
  for(const v of ['mixed','HEAD','../HEAD',web+' ',[revision]]){
    const rows=await collectCode(alert,{...config,revision:v},{execute});
    assert.equal(rows[0].label,'代码缺口');
  }
  await collectCode({...alert,rule:'../../foo'},{...config,revision},{execute});
  assert.equal(calls,0);
  const missing=await collectCode(alert,{...config,revision},{execute});
  assert.equal(calls,1);assert.doesNotMatch(JSON.stringify(missing),/private-content/);
  await assert.rejects(collectCode(alert,config,{signal:AbortSignal.abort(),execute}),{name:'AbortError'});
});

test('matching text outside the named function is not proof of its behavior',async()=>{
  const execute=async(_,args)=>args.at(-2)==='-t'?'commit':'func Register() {\n}\n'+source.replace('Register()','Different()');
  const result=await collectCode(alert,{...config,revision},{execute});
  assert.equal(result[1].label,'代码缺口');
});

function fakeReceipt(changes={},runChanges={}){
  const git=[];
  const execute=async(bin,args,options)=>{
    if(bin===config.gh){
      assert.deepEqual(args.slice(0,5),['api','--hostname','github.com','--method','GET']);
      const path=args.at(-1);
      if(path.endsWith('/workflows/prod.yml/runs?per_page=1'))
        return JSON.stringify({workflow_runs:[{id:42,run_attempt:2,status:'completed',conclusion:'success',
          head_sha:web,updated_at:new Date(alert.created-5000).toISOString(),...runChanges}]});
      if(path.endsWith('/runs/42/artifacts'))return JSON.stringify({artifacts:[{id:67,name:'prod-release-result-42',size_in_bytes:500}]});
      if(path.endsWith('/artifacts/67/zip'))return Buffer.from('archive');
      throw Error('unexpected API');
    }
    if(bin==='/usr/bin/python3'){
      assert.equal(options.input.toString(),'archive');
      return JSON.stringify({runtime:'cn-production',receipt_id:'42-2',status:'success',stage:'complete',
        scope:'web',release:web,backend_release:revision,...changes});
    }
    git.push(args.at(-1));
    return args.at(-2)==='-t'?'commit':source;
  };
  return {execute,git};
}

test('web-only receipt selects the actual backend instead of workflow or frontend SHA',async()=>{
  const mock=fakeReceipt();
  const rows=await collectCode(alert,config,mock);
  assert.equal(mock.git[0],revision);
  assert.match(rows[0].value,/回执，未核实实时进程/);
  assert.match(rows[1].value,/Register/);
  const full=fakeReceipt({scope:'full',backend_release:null,release:revision});
  await collectCode(alert,config,full);
  assert.equal(full.git[0],revision);
});

test('invalid, mismatched, ambiguous and post-alert deployments do not supply a version',async()=>{
  for(const mock of [fakeReceipt({runtime:'cn-alpha'}),fakeReceipt({receipt_id:'42-1'}),
    fakeReceipt({backend_release:null}),fakeReceipt({operation:'alpha_import'}),fakeReceipt({status:'failure'}),
    fakeReceipt({},{status:'in_progress'}),fakeReceipt({},{updated_at:new Date(alert.created+1).toISOString()})]){
    const rows=await collectCode(alert,config,mock);
    assert.equal(rows[0].label,'代码缺口');assert.equal(mock.git.length,0);
  }
});
