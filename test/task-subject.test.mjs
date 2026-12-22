import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeSubject,subjectOf} from '../lib/task-subject.mjs';

const a='https://github.com/example/project/pull/17',b='https://github.com/example/project/pull/18';
const other='https://github.com/another/project/pull/18';
const doc='https://example.feishu.cn/docx/AbCdEf';

test('subjects normalize immutable object identity without merging repositories or document tokens',()=>{
  assert.equal(normalizeSubject('https://GitHub.com/Example/Project/pull/17/files?diff=split#review'),a);
  assert.equal(normalizeSubject('https://Example.feishu.cn/docx/AbCdEf?from=chat#block'),doc);
  assert.notEqual(normalizeSubject(doc),normalizeSubject('https://example.feishu.cn/docx/abcdef'));
  assert.notEqual(normalizeSubject(b),normalizeSubject(other));
  assert.equal(normalizeSubject('T-ABCDEF12'),'task:T-abcdef12');
  for(const value of ['https://github.com.evil.test/example/project/pull/17','https://token@github.com/example/project/pull/17',
    'http://github.com/example/project/pull/17','https://example.feishu.cn.evil.test/docx/AbCdEf','https://github.com/example/project/issues/17'])
    assert.equal(normalizeSubject(value),null,value);
});

test('initial owner instructions and result titles identify their declared object',()=>{
  assert.equal(subjectOf('阅读这个pr的改动 '+a+' ，然后拟一份草稿').subject,a);
  assert.equal(subjectOf('@参与者 Baymax，**[PR #18]('+b+') 独立审阅完成**\n\n对比 PR #17 的做法。',{knownSubjects:[a,b]}).subject,b);
  assert.equal(subjectOf('PR #17 二审通过。另请参考 PR #18 的实现。',{knownSubjects:[a,b]}).subject,a);
  assert.equal(subjectOf('请三位分别 review 这个改动。\n\n**[PR #18]('+b+')**\n\n参考 PR #17。',{knownSubjects:[a,b]}).subject,b);
  assert.equal(subjectOf('review一下这份初稿 '+doc+'，可以评论').subject,doc);
  assert.equal(subjectOf('请继续任务 T-abcdef12').subject,'task:T-abcdef12');
});

test('short references resolve only against a unique verified catalog and never guess a repository',()=>{
  assert.equal(subjectOf('pr18也是一样，你结合意见修改',{knownSubjects:[a,b]}).subject,b);
  assert.equal(subjectOf('PR18 已评审',{knownSubjects:[]}).status,'ambiguous');
  assert.equal(subjectOf('PR18 已评审',{knownSubjects:[b,other]}).status,'ambiguous');
  assert.equal(subjectOf('PR18 已评审',{knownSubjects:[b,b]}).subject,b);
  assert.equal(subjectOf('[PR18]('+b+') 审阅通过',{knownSubjects:[b,other]}).subject,b);
});

test('standalone platform mentions do not hide a prose-prefixed task declaration',()=>{
  const mentions='@First Agent @Second Agent @Third';
  assert.equal(subjectOf(mentions+'\n麻烦三位独立二审 [PR #18]('+b+')，以最新提交为准。',{knownSubjects:[a,b]}).subject,b);
  assert.equal(subjectOf('@Baymax\nPR17 审阅完成\n\n参考 '+b,{knownSubjects:[a,b]}).subject,a);
  assert.equal(subjectOf('@Baymax\n请审阅 '+doc).subject,doc);
  assert.equal(subjectOf('@Baymax\n请继续 T-abcdef12').subject,'task:T-abcdef12');
  assert.equal(subjectOf('@Baymax\nPR17 和 PR18 需分别处理',{knownSubjects:[a,b]}).status,'ambiguous');
});

test('multiple title objects remain ambiguous; later evidence cannot change the stated task',()=>{
  const both=subjectOf('请对比 PR17 和 PR18',{knownSubjects:[a,b]});
  assert.equal(both.status,'ambiguous');assert.deepEqual(both.candidates,[a,b]);
  assert.equal(subjectOf('评审 '+a+' 和 '+b).status,'ambiguous');
  assert.equal(subjectOf('PR17 审阅完成\n\n## 参考\n'+b,{knownSubjects:[a,b]}).subject,a);
  assert.equal(subjectOf('审阅完成\n\n## 参考\nPR18 是对比对象',{knownSubjects:[a,b]}).status,'none');
  for(const text of ['OK没问题，发到群里吧','继续核对已完成步骤',''])assert.equal(subjectOf(text).status,'none');
});
