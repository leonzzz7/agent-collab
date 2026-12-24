import {test} from 'node:test';
import assert from 'node:assert/strict';
import {collectDetail} from '../lib/alert-detail.mjs';

const origin = 'https://prod.example.com';
const config = {enabled:true, origin};
const alert = {kind:'app', id:'../../test', rule:'https://untrusted.example.com'};

test('probes use the configured origin and fixed paths, never the alert or an admin session', async t=>{
  const called = [];
  t.mock.method(globalThis, 'fetch', async (url, options)=>{
    called.push(url);
    assert.equal(options.method,'GET');
    assert.equal(options.credentials,'omit');
    assert.equal(options.redirect,'error');
    assert.deepEqual(options.headers,{accept:'application/json'});
    return Response.json({status:'ok', operator:'private'});
  });
  const rows = await collectDetail(alert, config);
  assert.deepEqual(called, [origin+'/healthz',origin+'/readyz']);
  assert.deepEqual(rows.slice(0,2).map(x=>x.value), ['当前通过','当前通过']);
  assert.match(rows.at(-1).value,/未接入/);
  assert.ok(!JSON.stringify(rows).includes('private'));
});

test('only recognized failure responses count as negative evidence', async t=>{
  t.mock.method(globalThis,'fetch', async url=>{
    if(url.endsWith('/healthz')) throw Error('private');
    if(url.endsWith('/readyz')) return Response.json({status:'not_ready'},{status:503});
    return Response.json({status:'unavailable'},{status:503});
  });
  const rows=await collectDetail(alert, {...config,monitorProbe:true});
  assert.deepEqual(rows.slice(0,3).map(x=>x.value),['未能核实','当前未通过','当前未通过']);
  assert.ok(!JSON.stringify(rows).includes('private'));
});

test('rejects a login page, malformed and oversized payloads without forwarding content', async t=>{
  t.mock.method(globalThis,'fetch', async url=>{
    if(url.endsWith('/healthz')) return new Response('{"status":"ok"}');
    if(url.endsWith('/readyz')) return Response.json({status:'ok',data:'x'.repeat(2048)});
    return Response.json({status:'ok'},{status:503});
  });
  const rows=await collectDetail(alert, {...config,monitorProbe:true});
  assert.ok(rows.slice(0,3).every(row=>row.value==='未能核实'));
});

test('disabled, cloud, cancelled and invalid configurations make no requests', async t=>{
  const fetch=t.mock.method(globalThis,'fetch',async()=>Response.json({status:'ok'}));
  await collectDetail(alert, {origin});
  await collectDetail({kind:'cloud'},config);
  await collectDetail(alert,config,{signal:AbortSignal.abort()});
  for(const value of ['https://prod.example.com/api','http://example.com','https://user@prod.example.com','https://127.0.0.1']){
    await collectDetail(alert, {...config,origin:value});
  }
  assert.equal(fetch.mock.callCount(),0);
});
