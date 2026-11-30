import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, rmSync, realpathSync} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import {join, isAbsolute, relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import {codexEnvironment, codexConfigArgs,localAgentInstructions} from '../lib/codex-environment.mjs';
import {CodexBridge, runConversation} from '../lib/codex-bridge.mjs';
import {runAgent} from '../lib/agents.mjs';
import {Store} from '../lib/store.mjs';

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'collab-codex-isolation-')));
  const home = join(root, 'bot-home');
  mkdirSync(home, {mode: 0o700});
  for (const name of ['sessions', 'archived_sessions', 'locks', 'thread-writer-locks', 'sqlite', 'log']) {
    mkdirSync(join(home, name), {mode: 0o700});
  }
  t.after(() => rmSync(root, {recursive: true, force: true}));
  return {root, home};
}

function overridesFrom(args) {
  const values = new Map();
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] !== '-c' && args[i] !== '--config') continue;
    const [key, ...tail] = args[++i].split('=');
    if (['sqlite_home', 'log_dir'].includes(key)) values.set(key, JSON.parse(tail.join('=')));
  }
  return values;
}

function assertIsolated(captured, home) {
  assert.equal(captured.home, home);
  assert.equal(captured.sqlite, join(home, 'sqlite'));
  assert.equal(captured.thread, null);
  const args = overridesFrom(captured.args);
  assert.equal(args.get('sqlite_home'), join(home, 'sqlite'));
  assert.equal(args.get('log_dir'), join(home, 'log'));
}

function fakeCodex(root) {
  const bin = join(root, 'fake-codex');
  writeFileSync(bin, `#!${process.execPath}
const fs=require('node:fs');
const capture={home:process.env.CODEX_HOME,sqlite:process.env.CODEX_SQLITE_HOME,
 thread:process.env.CODEX_THREAD_ID??null,marker:process.env.TEST_MARKER,args:process.argv.slice(2)};
fs.appendFileSync(process.env.TEST_CAPTURE,JSON.stringify(capture)+'\\n');
const args=process.argv.slice(2);
if(args.includes('--version')){console.log('codex-test 0.0.0');process.exit(0);}
if(args.includes('login')&&args.includes('status')){console.log('Logged in using test identity');process.exit(0);}
if(args.includes('app-server')){
 require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const m=JSON.parse(line),send=x=>console.log(JSON.stringify(x));
  if(m.method==='initialize')send({id:m.id,result:{}});
  if(m.method==='account/read')send({id:m.id,result:{requiresOpenaiAuth:false,account:{type:'chatgpt'}}});
  if(['thread/start','thread/resume'].includes(m.method)){
   if(process.env.TEST_INSTRUCTIONS_CAPTURE)fs.appendFileSync(process.env.TEST_INSTRUCTIONS_CAPTURE,JSON.stringify({method:m.method,instructions:m.params.developerInstructions})+'\\n');
   if(m.params.sandbox!=='workspace-write'||m.params.approvalPolicy!=='on-request'||m.params.approvalsReviewer!=='auto_review')process.exit(21);
   send({id:m.id,result:{thread:{id:'isolated-thread'},sandbox:{type:'workspaceWrite'},approvalPolicy:'on-request',approvalsReviewer:'auto_review'}});
  }
  if(m.method==='turn/start'){
   send({id:m.id,result:{}});
   send({method:'item/completed',params:{threadId:'isolated-thread',item:{type:'agentMessage',text:'{"reply":"isolated","next":null}'}}});
   send({method:'turn/completed',params:{threadId:'isolated-thread',turn:{status:'completed'}}});
  }
 });
}else{
 let prompt='';process.stdin.on('data',chunk=>prompt+=chunk);
 process.stdin.resume();process.stdin.on('end',()=>{
  if(process.env.TEST_PROMPT_CAPTURE)fs.writeFileSync(process.env.TEST_PROMPT_CAPTURE,prompt);
  console.log(JSON.stringify({type:'thread.started',thread_id:'isolated-exec'}));
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'isolated'}}));
  console.log(JSON.stringify({type:'turn.completed'}));
 });
}
`, {mode: 0o755});
  return bin;
}

test('default Codex environment inherits ordinary settings but never the caller thread identity', () => {
  const inherited = process.env.CODEX_HOME;
  const environment = codexEnvironment({}, {TEST_MARKER: 'allowed', CODEX_THREAD_ID: 'caller-thread'});
  assert.equal(environment.TEST_MARKER, 'allowed');
  assert.equal(environment.PATH, process.env.PATH);
  assert.equal(environment.CODEX_HOME, inherited);
  assert.equal(environment.CODEX_THREAD_ID, undefined);
  assert.deepEqual(codexConfigArgs({}), []);
});

test('configured isolation pins environment and CLI storage overrides inside its dedicated home', t => {
  const {home} = fixture(t);
  const environment = codexEnvironment({codexHome: home}, {
    CODEX_HOME: join(homedir(), '.codex'), CODEX_SQLITE_HOME: '/tmp/desktop-sqlite',
    CODEX_THREAD_ID: 'caller-thread', TEST_MARKER: 'preserved',
  });
  assert.equal(environment.CODEX_HOME, home);
  assert.equal(environment.CODEX_SQLITE_HOME, join(home, 'sqlite'));
  assert.equal(environment.CODEX_THREAD_ID, undefined);
  assert.equal(environment.TEST_MARKER, 'preserved');
  const values = overridesFrom(codexConfigArgs({codexHome: home}));
  assert.equal(values.get('sqlite_home'), join(home, 'sqlite'));
  assert.equal(values.get('log_dir'), join(home, 'log'));
  assert.ok(isAbsolute(environment.CODEX_SQLITE_HOME));
  assert.ok(!relative(home, environment.CODEX_SQLITE_HOME).startsWith('..'));
});

test('private instructions belong only to their explicitly selected isolated home',t=>{
  const {root,home}=fixture(t),other=join(root,'other-home');mkdirSync(other,{mode:0o700});
  writeFileSync(join(home,'AGENT_INSTRUCTIONS.md'),'fixture-private-review-rule',{mode:0o600});
  assert.equal(localAgentInstructions({}),'');assert.equal(localAgentInstructions({codexHome:other}),'');
  assert.equal(localAgentInstructions({codexHome:home}),'fixture-private-review-rule');
  writeFileSync(join(home,'AGENT_INSTRUCTIONS.md'),'fixture-updated-review-rule');
  assert.equal(localAgentInstructions({codexHome:home}),'fixture-updated-review-rule');
});

test('new and resumed conversations receive private rules without changing risk review or global guidance links',async t=>{
  const {root,home}=fixture(t),bin=fakeCodex(root),capture=join(root,'environment.jsonl'),instructions=join(root,'instructions.jsonl');
  const common=join(root,'common.md');writeFileSync(common,'shared-preferences');symlinkSync(common,join(home,'AGENTS.md'));
  writeFileSync(join(home,'AGENT_INSTRUCTIONS.md'),'fixture-bot-specific-rule',{mode:0o600});
  for(const session of [undefined,'isolated-thread'])await runConversation({runtime:'codex',project:root,session},'conversation','test',{
    config:{codexBin:bin,codexHome:home,executionMode:'reviewed-autonomy',timeoutMs:5000},
    env:{TEST_CAPTURE:capture,TEST_INSTRUCTIONS_CAPTURE:instructions}});
  const records=readFileSync(instructions,'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(records.map(row=>row.method),['thread/start','thread/resume']);
  assert.ok(records.every(row=>row.instructions.includes('fixture-bot-specific-rule')&&row.instructions.includes('自动风险审核')));
  assert.equal(readFileSync(join(home,'AGENTS.md'),'utf8'),'shared-preferences');
});

test('invalid or desktop-shared homes fail closed before an executor can spawn', async t => {
  const {root} = fixture(t);
  const link = join(root, 'desktop-link');
  symlinkSync(join(homedir(), '.codex'), link, 'dir');
  for (const codexHome of ['relative-home', join(root, 'missing'), join(homedir(), '.codex'), link]) {
    assert.throws(() => codexEnvironment({codexHome}));
    const config = {codexHome, codexBin: join(root, 'never-invoke-real-codex')};
    assert.throws(() => new CodexBridge({config, project: root}));
    await assert.rejects(async () => runAgent({runtime: 'codex', project: root}, 'execute', 'test', {config}));
  }
});

test('session, archive, lock, sqlite and log symlinks cannot reconnect isolation to a shared store', t => {
  const {root} = fixture(t);
  const outside = join(root, 'shared-store');
  mkdirSync(outside, {mode: 0o700});
  for (const name of ['sessions', 'archived_sessions', 'locks', 'thread-writer-locks', 'sqlite', 'log']) {
    const home = join(root, 'unsafe-' + name);
    mkdirSync(home, {mode: 0o700});
    symlinkSync(outside, join(home, name), 'dir');
    assert.throws(() => codexEnvironment({codexHome: home}), name);
  }
});

test('new and resumed conversational child processes receive the isolated store and retain native risk review', async t => {
  const {root, home} = fixture(t), bin = fakeCodex(root), capture = join(root, 'bridge-environment.jsonl');
  for (const session of [undefined, 'isolated-thread']) {
    const result = await runConversation({runtime: 'codex', project: root, session}, 'conversation', 'test', {
      config: {codexBin: bin, codexHome: home, executionMode: 'reviewed-autonomy', timeoutMs: 5000},
      env: {TEST_CAPTURE: capture, TEST_MARKER: 'bridge', CODEX_HOME: '/tmp/wrong-home',
        CODEX_SQLITE_HOME: '/tmp/wrong-db', CODEX_THREAD_ID: 'caller-thread'},
    });
    assert.equal(result.session, 'isolated-thread');
    assert.deepEqual(JSON.parse(result.text), {reply: 'isolated', next: null});
  }
  const executions = readFileSync(capture, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(executions.length, 2);
  for (const execution of executions) {
    assertIsolated(execution, home);
    assert.equal(execution.marker, 'bridge');
  }
});

test('legacy Codex execute and discuss subprocesses cannot escape isolated storage through caller overrides', async t => {
  const {root, home} = fixture(t), bin = fakeCodex(root), capture = join(root, 'exec-environment.jsonl');
  for (const kind of ['execute', 'discuss']) {
    const result = await runAgent({runtime: 'codex', project: root}, kind, 'test', {
      config: {codexBin: bin, codexHome: home, timeoutMs: 5000},
      env: {TEST_CAPTURE: capture, TEST_MARKER: kind, CODEX_HOME: '/tmp/wrong-home',
        CODEX_SQLITE_HOME: '/tmp/wrong-db', CODEX_THREAD_ID: 'caller-thread'},
    });
    assert.equal(result.session, 'isolated-exec');
    assert.equal(result.text, 'isolated');
  }
  const executions = readFileSync(capture, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(executions.map(x => x.marker), ['execute', 'discuss']);
  for (const execution of executions) assertIsolated(execution, home);
});

test('legacy execution includes local rules only for the configured bot',async t=>{
  const {root,home}=fixture(t),bin=fakeCodex(root),capture=join(root,'exec-env.jsonl'),prompt=join(root,'exec-prompt.txt');
  writeFileSync(join(home,'AGENT_INSTRUCTIONS.md'),'fixture-local-legacy-rule',{mode:0o600});
  for(const scoped of [true,false]){
    await runAgent({runtime:'codex',project:root},'execute','fixture-original-task',{
      config:{codexBin:bin,...(scoped?{codexHome:home}:{}),timeoutMs:5000},env:{TEST_CAPTURE:capture,TEST_PROMPT_CAPTURE:prompt}});
    const text=readFileSync(prompt,'utf8');assert.ok(text.includes('fixture-original-task'));
    assert.equal(text.includes('fixture-local-legacy-rule'),scoped);
  }
});

test('doctor checks Codex login in the same isolated environment as its app-server handshake', t => {
  const {root, home} = fixture(t), bin = fakeCodex(root), capture = join(root, 'doctor-environment.jsonl');
  const state = join(root, 'bridge-state');
  mkdirSync(state, {mode: 0o700});
  const config = {appId: 'cli_test', appSecret: 'test-placeholder-only', botId: 'ou_test', owner: 'ou_owner',
    chatId: 'oc_test', runtime: 'codex', project: root, codexBin: bin, claudeBin: join(root, 'absent-claude'),
    codexHome: home, executionMode: 'reviewed-autonomy'};
  writeFileSync(join(state, 'config.json'), JSON.stringify(config), {mode: 0o600});
  const store = new Store(join(state, 'state.sqlite'));
  store.close();
  const adapter = new URL('../lib/feishu.mjs', import.meta.url).href;
  const loader = join(root, 'doctor-mock.mjs');
  writeFileSync(loader, `import {Feishu} from ${JSON.stringify(adapter)};
Feishu.discover=async()=>({botId:'ou_test'});
Feishu.prototype.bots=async()=>[{bot_id:'ou_test'}];
Feishu.prototype.history=async()=>({items:[],hasMore:false});
Feishu.prototype.announcement=async()=>({text:'',revision:'1',source:'test'});
`);
  const result = spawnSync(process.execPath, ['--import', loader, fileURLToPath(new URL('../cli.mjs', import.meta.url)), 'doctor'], {
    cwd: root, encoding: 'utf8', timeout: 10000,
    env: {...process.env, AGENT_COLLAB_HOME: state, TEST_CAPTURE: capture,
      CODEX_HOME: '/tmp/wrong-home', CODEX_SQLITE_HOME: '/tmp/wrong-db', CODEX_THREAD_ID: 'caller-thread'},
  });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.codex.authenticated, true);
  assert.equal(report.bridge.ready, true);
  const executions = readFileSync(capture, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(executions.length, 3);
  assert.ok(executions.some(x => x.args.includes('login') && x.args.includes('status')));
  assert.ok(executions.some(x => x.args.includes('app-server')));
  for (const execution of executions.filter(x => !x.args.includes('--version'))) assertIsolated(execution, home);
});
