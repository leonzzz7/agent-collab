import test from 'node:test';
import assert from 'node:assert/strict';
import {collectRds} from '../lib/alert-rds.mjs';

const cloud={cli:'/example/aliyun',region:'cn-test',rds:'pgm-test'};
const alert={created:Date.now(),text:'not-a-selector',id:'arbitrary'};
const attr=[{DBInstanceId:cloud.rds,Engine:'PostgreSQL',MaxConnections:500}];
const res=data=>({stdout:JSON.stringify(data)});
const point=(ago,Maximum,instanceId=cloud.rds)=>({timestamp:alert.created-ago,Maximum,instanceId});
const arg=(args,key)=>args[args.indexOf(key)+1];

test('RDS queries are read-only, pinned, bounded and compare adjacent windows without inventing a trigger',async()=>{
  const calls=[];
  const rows=await collectRds(alert,cloud,{execute:async(bin,args,options)=>{
    calls.push({bin,args,options});
    if(args[0]==='rds')return res(attr);
    const points=arg(args,'--Period')==='5'?[]:[point(600000,31.2),point(300000,12),
      point(300000,0),point(90000,8.3),point(600001,96),point(0,97),point(10000,98,'pgm-other'),
      point(10,'99'),point(20,-6)];
    return res({Code:'200',Success:true,Datapoints:JSON.stringify(points)});
  }});
  assert.equal(calls.length,8);
  for(const {bin,args,options} of calls){
    assert.equal(bin,cloud.cli);assert.equal(options.timeout,5000);assert.ok(!options.shell);
    assert.equal(arg(args,'--region'),cloud.region);
    assert.doesNotMatch(args.join(' '),/not-a-selector|arbitrary/);
    if(args[0]==='rds'){
      assert.equal(args[1],'DescribeDBInstanceAttribute');
      assert.equal(arg(args,'--DBInstanceId'),cloud.rds);
      assert.match(arg(args,'--cli-query'),/MaxConnections/);
    }else{
      assert.deepEqual(args.slice(0,2),['cms','DescribeMetricList']);
      assert.equal(arg(args,'--Namespace'),'acs_rds_dashboard');
      assert.deepEqual(JSON.parse(arg(args,'--Dimensions')),[{instanceId:cloud.rds}]);
      assert.equal(Number(arg(args,'--StartTime')),alert.created-600000);
      assert.equal(Number(arg(args,'--EndTime')),alert.created);
    }
  }
  assert.deepEqual(rows.map(r=>r.label),['数据库连接','事务与等待']);
  assert.match(rows[0].value,/上限 500 个/);
  assert.match(rows[0].value,/总连接 31.2（1 点） → 12（2 点），末次 8.3，距通知 90 秒/);
  assert.match(rows[0].value,/5 秒总连接峰值 无有效样本/);
  assert.match(rows[1].value,/执行超 1 分钟事务 31.2/);
  assert.doesNotMatch(JSON.stringify(rows),/pgm-|cn-test|arbitrary|%/);
});

test('partial failures are separate from zero and malformed or paginated responses remain private',async()=>{
  const rows=await collectRds(alert,cloud,{execute:async(_,args)=>{
    if(args[0]==='rds')throw Error('secret');
    const key=arg(args,'--MetricName');
    if(key==='PG_ConnectionActive')throw Error('secret');
    if(key==='PG_ConnectionIdle')return res({Code:200,Success:true,Datapoints:'secret'});
    return res({Code:200,Success:true,NextToken:key==='PG_ConnectionWaiting'?'secret':null,Datapoints:[point(1,0)]});
  }});
  assert.match(rows[0].value,/上限 未能核实/);
  assert.match(rows[0].value,/活跃 查询失败，空闲 查询失败/);
  assert.match(rows[1].value,/等待连接 查询失败，执行超 1 分钟事务 缺样 → 0（1 点）/);
  assert.doesNotMatch(JSON.stringify(rows),/secret/);
});

test('invalid targets, abort and a mismatched instance do not proceed to metrics',async()=>{
  let calls=0;
  const execute=async()=>{calls++;return res([{...attr[0],DBInstanceId:'pgm-other'}]);};
  for(const invalid of [null,{...cloud,region:'--x'},{...cloud,cli:'aliyun'},{...cloud,rds:'pgm-1;bad'}])
    await collectRds(alert,invalid,{execute});
  await collectRds({created:NaN},cloud,{execute});
  await assert.rejects(collectRds(alert,cloud,{execute,signal:AbortSignal.abort()}),{name:'AbortError'});
  assert.equal(calls,0);
  const rows=await collectRds(alert,cloud,{execute});
  assert.equal(calls,1);assert.match(rows[0].value,/不匹配/);
});
