import test from 'node:test';
import assert from 'node:assert/strict';
import {plainText} from '../lib/plain-text.mjs';

test('formats headings, links, emphasis and lists for Feishu text messages', () => {
  const source = '# 评审结果\n\n* **通过** [PR #78](https://github.com/example/repo/pull/78)\n+ 参考 [文档](https://example.com/a_(b)) 和 [工单](https://example.com/ticket)';
  assert.equal(plainText(source), '【评审结果】\n\n- 通过 PR #78（https://github.com/example/repo/pull/78）\n- 参考 文档（https://example.com/a_(b)） 和 工单（https://example.com/ticket）');
});

test('keeps native mentions, inline code, fenced code, indentation and URLs intact', () => {
  const source = '<at user_id="ou_person">参与者</at> 请运行 `git show --format=%H`\n```js\n  const value = "**literal** [x](https://x)";\n```\n原始地址 https://example.com/a_b';
  assert.equal(plainText(source), '<at user_id="ou_person">参与者</at> 请运行 git show --format=%H\n代码（js）\n  const value = "**literal** [x](https://x)";\n代码结束\n原始地址 https://example.com/a_b');
});

test('renders a Markdown table as labelled rows while retaining escaped pipes', () => {
  const source = '| 项目 | 结果 |\n| :--- | ---: |\n| PR | **通过** |\n| 逻辑 | `a|b` 和 A\\|B |\n\n下一步';
  assert.equal(plainText(source), '- 项目：PR；结果：通过\n- 项目：逻辑；结果：a|b 和 A|B\n\n下一步');
});

test('formats visible protocol text while preserving each protocol tail byte for byte', () => {
  for (const [visible,expected,tail] of [['**问题**','问题','{"kind":"request"}'],['[PR](https://example.com)','PR（https://example.com）','{broken']]) {
    assert.equal(plainText(visible+'\n[agent-collab:v1]'+tail),expected+'\n[agent-collab:v1]'+tail);
  }
});

test('leaves unknown link schemes and unclosed code blocks intact', () => {
  const source = '[本地](file:///x)\n```js\nconst a = "**bold**";';
  assert.equal(plainText(source), source);
});
