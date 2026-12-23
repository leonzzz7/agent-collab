import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createProjectReviewTools,createUnifiedProjectReviewTools} from '../lib/project-review-tools.mjs';

const base='a'.repeat(40),head='b'.repeat(40),tree='c'.repeat(40),subtree='d'.repeat(40);
const text='export const example = 42;\n';
const blob=createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex');
test('local review tools read project files and reject secrets, traversal and symlinks',async t=>{
  const project=mkdtempSync(join(tmpdir(),'review-local-'));t.after(()=>rmSync(project,{recursive:true,force:true}));
  writeFileSync(join(project,'source.js'),text);writeFileSync(join(project,'.env'),'private');
  symlinkSync('/etc',join(project,'external'));
  for(const dir of ['.ikigen-dev','.references','.worktrees'])mkdirSync(join(project,dir));
  writeFileSync(join(project,'.ikigen-dev/private.txt'),'local notes');
  const tool=createUnifiedProjectReviewTools({project});
  assert.equal((await tool.call('local_project_file',{path:'source.js'})).content,text);
  assert.deepEqual((await tool.call('local_project_tree',{path:''})).entries.map(entry=>entry.path),['source.js']);
  for(const path of ['.env','../outside','external/passwd','.ikigen-dev/private.txt','.references/code','.worktrees/other/src'])
    await assert.rejects(tool.call('local_project_file',{path}));
});
function fixture(t,{remote='git@github.com:leonzzz7/project.git',overrides={}}={}){
  const project=mkdtempSync(join(tmpdir(),'review-tools-'));t.after(()=>rmSync(project,{recursive:true,force:true}));
  const calls=[];
  const files=Array.from({length:12},(_,i)=>({filename:`src/file${i}.js`,status:'modified',additions:1,deletions:0,patch:`+line${i}`}));
  files.push({filename:'.env',status:'modified',additions:1,deletions:0,patch:'+SECRET=hidden'});
  files.push({filename:'src/private.js',status:'modified',additions:1,deletions:0,patch:'+password="longsecretvalue"'});
  const data={
    'pulls/50':{number:50,state:'open',draft:true,title:'Review example',base:{sha:base,repo:{full_name:'leonzzz7/project'}},head:{sha:head,repo:{full_name:'leonzzz7/project'}}},
    [`commits/${base}`]:{sha:base,commit:{tree:{sha:tree}}},[`commits/${head}`]:{sha:head,commit:{tree:{sha:tree}}},
    [`git/trees/${tree}`]:{sha:tree,truncated:false,tree:[{path:'src',type:'tree',mode:'040000',sha:subtree},{path:'.env',type:'blob',mode:'100644',sha:blob,size:1},{path:'link',type:'blob',mode:'120000',sha:blob,size:1}]},
    [`git/trees/${subtree}`]:{sha:subtree,truncated:false,tree:[{path:'example.js',type:'blob',mode:'100644',sha:blob,size:Buffer.byteLength(text)},...Array.from({length:12},(_,i)=>({path:`file${i}.js`,type:'blob',mode:'100644',sha:blob,size:Buffer.byteLength(text)}))]},
    [`git/blobs/${blob}`]:{sha:blob,encoding:'base64',size:Buffer.byteLength(text),content:Buffer.from(text).toString('base64')},
    [`compare/${base}...${head}?per_page=100&page=1`]:{base_commit:{sha:base},status:'ahead',total_commits:1,files}
  };
  Object.assign(data,overrides);
  return {project,calls,execute:async(command,args)=>{
    calls.push({command,args});if(command==='git')return remote+'\n';
    assert.equal(command,'gh');assert.deepEqual(args.slice(0,5),['api','--hostname','github.com','--method','GET']);
    assert.ok(args[5].startsWith('repos/leonzzz7/project/'));
    const key=args[5].slice('repos/leonzzz7/project/'.length);
    if(!Object.hasOwn(data,key))throw Error('unmocked endpoint');return JSON.stringify(data[key]);
  }};
}

test('pull request metadata resolves immutable commits only for the configured repository',async t=>{
  const f=fixture(t),tool=await createProjectReviewTools(f);
  assert.deepEqual(await tool.call('project_pr',{number:50}),{number:50,base,head,state:'open',draft:true,title:'Review example',titleTruncated:false});
  assert.deepEqual(f.calls.at(-1).args.slice(-1),['repos/leonzzz7/project/pulls/50']);
  await assert.rejects(tool.call('project_pr',{number:51}),/GitHub read failed/);
  const count=f.calls.length;
  for(const number of ['50?state=all',0,-1,1.2,Infinity,1000000001])await assert.rejects(tool.call('project_pr',{number}),/Invalid/);
  await assert.rejects(tool.call('project_pr',{number:50,repository:'other'}),/Invalid/);
  assert.equal(f.calls.length,count);
});

test('pull request metadata rejects cross-fork identities and redacts sensitive titles',async t=>{
  const original={number:50,state:'open',draft:false,title:'Review example',base:{sha:base,repo:{full_name:'leonzzz7/project'}},head:{sha:head,repo:{full_name:'leonzzz7/project'}}};
  for(const changed of [
    {...original,head:{sha:head,repo:{full_name:'other/project'}}},
    {...original,base:{sha:base,repo:{full_name:'other/project'}}},
    {...original,head:{sha:head,repo:null}}
  ]){
    const f=fixture(t,{overrides:{'pulls/50':changed}}),tool=await createProjectReviewTools(f);
    await assert.rejects(tool.call('project_pr',{number:50}),/unapproved repository/);
  }
  const invalid=fixture(t,{overrides:{'pulls/50':{...original,head:{...original.head,sha:'main'}}}});
  await assert.rejects((await createProjectReviewTools(invalid)).call('project_pr',{number:50}),/Invalid pull request response/);
  const f=fixture(t,{overrides:{'pulls/50':{...original,title:'postgres://user:password@localhost/db'}}}),tool=await createProjectReviewTools(f);
  const result=await tool.call('project_pr',{number:50});
  assert.equal(result.title,'[sensitive title omitted]');assert.equal(result.titleTruncated,true);
  assert.doesNotMatch(JSON.stringify(result),/password/);
});

test('reads only verified project commit paths and rejects links and sensitive paths',async t=>{
  const f=fixture(t),tool=await createProjectReviewTools(f);
  const root=await tool.call('project_tree',{commit:head,path:''});
  assert.deepEqual(root.entries.map(x=>x.path),['src']);assert.equal(root.omitted,2);
  assert.equal((await tool.call('project_file',{commit:head,path:'src/example.js'})).content,text);
  for(const path of ['../.env','src/../.env','.env','src/%2e%2e/x','link','src/a?b','/etc/passwd'])
    await assert.rejects(tool.call('project_file',{commit:head,path}));
  for(const args of [{commit:'HEAD',path:'src/example.js'},{commit:head,path:'src/example.js',url:'https://evil'}])
    await assert.rejects(tool.call('project_file',args));
  assert.ok(f.calls.every(x=>x.command==='git'||x.command==='gh'));
});

test('compare pages bounded files and patches while filtering sensitive content',async t=>{
  const f=fixture(t),tool=await createProjectReviewTools(f);
  const page=await tool.call('project_compare',{base,head,offset:10,limit:5});
  assert.deepEqual(page.files.map(x=>x.path),['src/file10.js','src/file11.js','src/private.js']);
  assert.equal(page.files[2].patch,null);assert.equal(page.files[2].patchTruncated,true);
  assert.equal(page.omitted,1);assert.equal(page.nextOffset,null);
  await assert.rejects(tool.call('project_compare',{base,head,offset:-1}));
  await assert.rejects(tool.call('project_compare',{base,head,limit:11}));
});

test('compare does not expose symlink or submodule patches',async t=>{
  const overrides={
    [`git/trees/${subtree}`]:{sha:subtree,truncated:false,tree:[{path:'link',type:'blob',mode:'120000',sha:blob,size:12},{path:'module',type:'commit',mode:'160000',sha:blob}]},
    [`compare/${base}...${head}?per_page=100&page=1`]:{base_commit:{sha:base},status:'ahead',total_commits:1,files:[
      {filename:'src/link',status:'added',additions:1,deletions:0,patch:'+../../../private'},
      {filename:'src/module',status:'added',additions:1,deletions:0,patch:'+Subproject commit abc'}]}
  };
  const f=fixture(t,{overrides}),tool=await createProjectReviewTools(f);
  const output=await tool.call('project_compare',{base,head});
  assert.deepEqual(output.files.map(file=>file.patch),[null,null]);
  assert.ok(output.files.every(file=>file.patchTruncated));
});

test('rejects unsupported origin and prevents API endpoint injection',async t=>{
  for(const remote of ['https://evil.test/a/b','https://user:pass@github.com/a/b','https://github.com/a/b?x=1','git@github.com:a/../../b']){
    const f=fixture(t,{remote});await assert.rejects(createProjectReviewTools(f),/origin/);
  }
  const f=fixture(t),tool=await createProjectReviewTools(f);
  await assert.rejects(tool.call('project_tree',{commit:head,path:'src/../../other'}));
  await assert.rejects(tool.call('gh',{endpoint:'repos/other'}));
  assert.equal(f.calls.length,1);
});

test('rejects truncated path walks and blobs with invalid identity or credentials',async t=>{
  const badTree={sha:tree,truncated:true,tree:[]};
  const f=fixture(t,{overrides:{[`git/trees/${tree}`]:badTree}}),tool=await createProjectReviewTools(f);
  await assert.rejects(tool.call('project_file',{commit:head,path:'src/example.js'}),/truncated/);
  const g=fixture(t,{overrides:{[`git/blobs/${blob}`]:{sha:blob,encoding:'base64',size:Buffer.byteLength(text),content:Buffer.from('x'.repeat(Buffer.byteLength(text))).toString('base64')}}});
  const other=await createProjectReviewTools(g);await assert.rejects(other.call('project_file',{commit:head,path:'src/example.js'}),/identity/);
  const secret='const api_key="supersecretvalue";\n';
  const secretBlob=createHash('sha1').update(`blob ${Buffer.byteLength(secret)}\0`).update(secret).digest('hex');
  const h=fixture(t,{overrides:{
    [`git/trees/${subtree}`]:{sha:subtree,truncated:false,tree:[{path:'example.js',type:'blob',mode:'100644',sha:secretBlob,size:Buffer.byteLength(secret)}]},
    [`git/blobs/${secretBlob}`]:{sha:secretBlob,encoding:'base64',size:Buffer.byteLength(secret),content:Buffer.from(secret).toString('base64')}
  }});
  const third=await createProjectReviewTools(h);await assert.rejects(third.call('project_file',{commit:head,path:'src/example.js'}),/sensitive/);
});

test('limits total tool invocations before any further API request',async t=>{
  const f=fixture(t),tool=await createProjectReviewTools(f);
  for(let n=0;n<200;n++)await assert.rejects(tool.call('not_a_tool',{}));
  await assert.rejects(tool.call('project_tree',{commit:head,path:''}),/limit/);
  assert.equal(f.calls.length,1);
});

test('file and patch reject representative connection, authorization and private-key secrets',async t=>{
  const samples=[
    'postgresql://sample_user:sample_password@db.example/test',
    'mysql://sample_user:sample_password@db.example/test',
    'mongodb+srv://sample_user:sample_password@db.example/test',
    'Authorization: Basic c2FtcGxlOnBhc3N3b3Jk',
    'Authorization: Bearer sample-access-token-value',
    '-----BEGIN RSA PRIVATE KEY-----\nSAMPLE\n-----END RSA PRIVATE KEY-----',
    '-----BEGIN OPENSSH PRIVATE KEY-----\nSAMPLE\n-----END OPENSSH PRIVATE KEY-----',
    'PuTTY-User-Key-File-3: ssh-ed25519'
  ];
  for(const secret of samples){
    const content=`const value = ${JSON.stringify(secret)};\n`;
    const secretBlob=createHash('sha1').update(`blob ${Buffer.byteLength(content)}\0`).update(content).digest('hex');
    const f=fixture(t,{overrides:{
      [`git/trees/${subtree}`]:{sha:subtree,truncated:false,tree:[{path:'example.js',type:'blob',mode:'100644',sha:secretBlob,size:Buffer.byteLength(content)}]},
      [`git/blobs/${secretBlob}`]:{sha:secretBlob,encoding:'base64',size:Buffer.byteLength(content),content:Buffer.from(content).toString('base64')},
      [`compare/${base}...${head}?per_page=100&page=1`]:{base_commit:{sha:base},status:'ahead',total_commits:1,files:[{filename:'src/example.js',status:'modified',additions:1,deletions:0,patch:`+${content}`}]}
    }});
    const tool=await createProjectReviewTools(f);
    await assert.rejects(tool.call('project_file',{commit:head,path:'src/example.js'}),error=>/sensitive/.test(error.message)&&!error.message.includes(secret));
    const result=await tool.call('project_compare',{base,head});
    assert.equal(result.files[0].patch,null);assert.equal(result.files[0].patchTruncated,true);
    assert.equal(JSON.stringify(result).includes(secret),false);
  }
});

test('compare paginates commit metadata, bounds patches and marks platform caps',async t=>{
  const files=Array.from({length:300},(_,i)=>({filename:`file${i}.js`,status:'modified',additions:1,deletions:0,patch:'x'.repeat(13000)}));
  const first={base_commit:{sha:base},status:'ahead',total_commits:301,files};
  const rest={base_commit:{sha:base},status:'ahead',total_commits:301};
  const overrides={
    [`git/trees/${tree}`]:{sha:tree,truncated:false,tree:Array.from({length:300},(_,i)=>({path:`file${i}.js`,type:'blob',mode:'100644',sha:blob,size:Buffer.byteLength(text)}))},
    [`compare/${base}...${head}?per_page=100&page=1`]:first,
    [`compare/${base}...${head}?per_page=100&page=2`]:rest,
    [`compare/${base}...${head}?per_page=100&page=3`]:rest
  };
  const f=fixture(t,{overrides}),tool=await createProjectReviewTools(f);
  const output=await tool.call('project_compare',{base,head,offset:0,limit:2});
  assert.equal(output.incomplete,true);assert.equal(output.nextOffset,2);assert.equal(output.files.length,2);
  assert.equal(output.files[0].patch.length,12000);assert.equal(output.files[0].patchTruncated,true);
  assert.equal(f.calls.filter(x=>x.args.at(-1).includes('/compare/')).length,3);
  assert.equal(f.calls.some(x=>x.args.at(-1).includes('page=4')),false);
});
