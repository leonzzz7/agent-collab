import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readlinkSync,rmSync,statSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {isolatedCodexLaunch} from '../lib/codex-isolation.mjs';

const hasSandbox=process.platform==='darwin'&&existsSync('/usr/bin/sandbox-exec');

test('an isolated Codex child cannot read symlinked global instructions or their target',
  {skip:!hasSandbox},t=>{
    const fixture=mkdtempSync(join(tmpdir(),'codex-isolation-test-'));
    const codexHome=join(fixture,'codex-home'),privateDir=join(fixture,'private');
    mkdirSync(codexHome,{mode:0o700});mkdirSync(privateDir,{mode:0o700});
    t.after(()=>rmSync(fixture,{recursive:true,force:true}));
    const target=join(privateDir,'instructions.txt'),link=join(codexHome,'AGENTS.md');
    const override=join(codexHome,'AGENTS.override.md'),ordinary=join(fixture,'ordinary.txt');
    writeFileSync(target,'synthetic instruction',{mode:0o600});
    writeFileSync(override,'synthetic override',{mode:0o600});
    writeFileSync(ordinary,'synthetic ordinary file',{mode:0o600});
    symlinkSync(target,link);
    const environment={...process.env,CODEX_HOME:codexHome};
    const code=`const fs=require('node:fs');
      const result={};
      for(const [key,path] of [['link',process.argv[1]],['target',process.argv[2]],['override',process.argv[3]],['ordinary',process.argv[4]]]){
        try{result[key]={read:true,value:fs.readFileSync(path,'utf8')};}
        catch(error){result[key]={read:false,code:error.code};}
      }
      process.stdout.write(JSON.stringify(result));`;
    const launch=isolatedCodexLaunch(process.execPath,['-e',code,link,target,override,ordinary],environment);
    t.after(()=>launch.cleanup());
    assert.equal(launch.command,'/usr/bin/sandbox-exec');
    assert.equal(launch.args[0],'-f');
    const profile=launch.args[1],profileDir=dirname(profile);
    assert.equal(statSync(profile).mode&0o777,0o600);
    const child=spawnSync(launch.command,launch.args,{env:environment,encoding:'utf8',timeout:10000});
    assert.ifError(child.error);
    assert.equal(child.status,0,child.stderr);
    const result=JSON.parse(child.stdout);
    for(const name of ['link','target','override']){
      assert.equal(result[name].read,false,name);
      assert.ok(['EACCES','EPERM'].includes(result[name].code),name+' must be denied by the child sandbox');
    }
    assert.deepEqual(result.ordinary,{read:true,value:'synthetic ordinary file'});
    launch.cleanup();
    assert.equal(existsSync(profile),false);assert.equal(existsSync(profileDir),false);
    assert.equal(readlinkSync(link),target);
    assert.equal(readFileSync(target,'utf8'),'synthetic instruction');
    assert.equal(readFileSync(override,'utf8'),'synthetic override');
    assert.equal(readFileSync(ordinary,'utf8'),'synthetic ordinary file');
  });
