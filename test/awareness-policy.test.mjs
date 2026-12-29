import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {awarenessEnabled} from '../lib/awareness-policy.mjs';

test('group awareness policy defaults on, disables only listed groups, and rejects invalid private configuration',t=>{
  const root=mkdtempSync(join(tmpdir(),'awareness-policy-')),path=join(root,'awareness-policy.json'),errors=[];
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  assert.equal(awarenessEnabled(root,'oc_a'),true);
  writeFileSync(path,JSON.stringify({version:1,disabledChats:['oc_a']}),{mode:0o600});
  assert.equal(awarenessEnabled(root,'oc_a'),false);assert.equal(awarenessEnabled(root,'oc_b'),true);
  chmodSync(path,0o644);
  assert.equal(awarenessEnabled(root,'oc_b',x=>errors.push(x)),false);
  assert.deepEqual(errors,['群感知配置无效']);
});
