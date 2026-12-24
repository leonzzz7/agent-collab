import test from 'node:test';
import assert from 'node:assert/strict';
import {collectEvidence,collectTrend} from '../lib/alert-evidence.mjs';

const config={region:'cn-example',cli:'/example/bin/aliyun',ecs:'i-ecs',rds:'pgm-rds',redis:'r-redis'};
const alert={created:Date.now(),rule:'untrusted arguments',id:'https://invalid.test/'};
const response=rows=>({stdout:JSON.stringify({Success:true,Code:'200',Datapoints:JSON.stringify(rows)})});

test('cloud evidence fixes command, instance and time boundaries and only discloses bounded aggregates',async()=>{
  let active=0,highest=0;
  const calls=[];
  const data=await collectEvidence(alert,config,{execute:async(cli,args,opts)=>{
    calls.push({cli,args,opts});
    active++;highest=Math.max(highest,active);
    await Promise.resolve();active--;
    const [{instanceId}]=JSON.parse(args.at(-1));
    const point={instanceId,timestamp:alert.created-60_000,Maximum:18.2,userId:'private-field'};
    return response([point,{...point,timestamp:alert.created-120_000,Maximum:40.125},
      {...point,instanceId:'i-unrelated',Maximum:98},{...point,timestamp:alert.created-360_000,Maximum:93},
      {...point,timestamp:alert.created,Maximum:91},{...point,Maximum:'98'}]);
  }});
  assert.equal(highest,3);assert.equal(calls.length,8);
  for(const {cli,args,opts} of calls){
    assert.equal(cli,config.cli);assert.deepEqual(args.slice(0,2),['cms','DescribeMetricList']);
    assert.equal(args[args.indexOf('--StartTime')+1],String(alert.created-300_000));
    assert.equal(args[args.indexOf('--EndTime')+1],String(alert.created));
    assert.equal(opts.timeout,5000);assert.ok(!opts.shell);
    assert.doesNotMatch(args.join(' '),/untrusted|https:/);
  }
  assert.equal(data[0].value,'CPU 40.1%（2 点），内存 40.1%（2 点）');
  assert.equal(data[1].value,'CPU 40.1%（2 点），内存 40.1%（2 点），连接 40.1%（2 点）');
  assert.equal(data[2].value,data[1].value);
  assert.doesNotMatch(JSON.stringify(data),/i-ecs|pgm-rds|r-redis|private-field/);
});

test('cloud errors and missing samples stay distinct and never leak diagnostics',async()=>{
  const execute=async(cli,args)=>{
    if(args.includes('CPUUtilization'))throw Error('private-credential');
    if(args.includes('ConnectionUsage'))return {stdout:'{"Success":false,"error":"private-credential"}'};
    return response([]);
  };
  const result=await collectEvidence(alert,{...config,redis:'r-abc;bad'},{execute});
  assert.equal(result[0].value,'CPU 查询失败，内存 无有效样本');
  assert.match(result[1].value,/连接 查询失败/);
  assert.equal(result[2].value,'未配置目标实例');
  assert.doesNotMatch(JSON.stringify(result),/private-credential|0%/);
});

test('invalid configuration and cancellation prevent cloud access',async()=>{
  let calls=0;
  const execute=async()=>{calls++;throw Error('unexpected');};
  for(const c of [undefined,{...config,cli:'/bin/sh'},{...config,region:'--debug'}]){
    const data=await collectEvidence(alert,c,{execute});
    assert.match(data[0].value,/未配置/);
  }
  await collectEvidence({created:NaN},config,{execute});
  await assert.rejects(collectEvidence(alert,config,{signal:AbortSignal.abort(),execute}),{name:'AbortError'});
  assert.equal(calls,0);
});

test('pressure counts distinct high samples and ignores repeated points',async()=>{
  const result=await collectEvidence(alert,config,{execute:async(_,args)=>{
    const [{instanceId}]=JSON.parse(args.at(-1));
    const point={instanceId,timestamp:alert.created-60_000,Maximum:92};
    return response([point,point,{...point,timestamp:alert.created-120_000,Maximum:instanceId===config.ecs?94:55}]);
  }});
  assert.match(result[0].value,/其中 2 点达到 90%/);
  assert.doesNotMatch(result[1].value,/达到/);
});

test('trends use two disjoint windows on the bound database and distinguish missing from zero',async()=>{
  const calls=[];
  const result=await collectTrend({...alert,rule:'云监控 数据库连接数'},config,{execute:async(cli,args)=>{
    calls.push(args);assert.equal(JSON.parse(args.at(-1))[0].instanceId,config.rds);
    const p={instanceId:config.rds,timestamp:alert.created-300000,Maximum:0};
    return response([p,{...p,timestamp:alert.created-300001,Maximum:30},{...p,instanceId:'unrelated',Maximum:80}]);
  }});
  assert.equal(calls.length,3);assert.match(result[0].value,/连接 30.0%（1 点） → 0.0%（1 点）/);
});
