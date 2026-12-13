import test from 'node:test';
import assert from 'node:assert/strict';
import { copyToken } from '../public/token-copy.js';
import { createNativeClient } from '../public/mobile.js';

function fixture() {
  const calls = [];
  const input = { value: 'simulated text for clipboard testing' };
  const ownerDocument = {
    activeElement: { focus: () => calls.push('restore') },
    createElement(name) {
      assert.equal(name, 'textarea');
      return {
        focus() { calls.push('focus'); },
        select() { calls.push('select'); },
        setSelectionRange(start, end) { assert.deepEqual([start, end], [0, input.value.length]); },
        remove() { assert.equal(this.value, ''); calls.push('cleanup'); },
      };
    },
    execCommand(action) { calls.push(action); return action === 'copy'; },
  };
  const panel = { ownerDocument, hidden: false, append(field) {
    assert.equal(field.value, input.value);
    assert.equal(field.readOnly, true);
    calls.push('append');
  } };
  const browser = { isSecureContext: false, navigator: {} };
  return { input, panel, browser, calls };
}

test('内网 HTTP 无 Clipboard API：在点击事件内同步复制，立即清除临时文本并恢复焦点', async () => {
  const env = fixture();
  const result = copyToken(env);
  assert.deepEqual(env.calls, ['append', 'focus', 'select', 'copy', 'cleanup', 'restore']);
  assert.equal(await result, true);
});

test('安全上下文优先浏览器复制，权限受限时回退；全部被拒绝时返回失败供手动全选', async () => {
  const env = fixture();
  env.browser.isSecureContext = true;
  env.browser.navigator.clipboard = { writeText: async text => { assert.equal(text, env.input.value); } };
  assert.equal(await copyToken(env), true);
  assert.deepEqual(env.calls, []);
  env.browser.navigator.clipboard.writeText = async () => { throw new Error('denied'); };
  assert.equal(await copyToken(env), true);
  assert.ok(env.calls.includes('copy'));
  env.panel.ownerDocument.execCommand = () => { throw new Error('denied'); };
  assert.equal(await copyToken(env), false);
  assert.deepEqual(env.calls.slice(-2), ['cleanup', 'restore']);
  delete env.panel.ownerDocument.execCommand;
  assert.equal(await copyToken(env), false);
});

test('安卓桥只发送复制请求并检查回执；旧版不支持时使用网页兼容复制', async () => {
  const env = fixture();
  let accepted = true;
  const bridge = { postMessage(raw) {
    const { id, type, token } = JSON.parse(raw);
    assert.equal(type, 'copyToken');
    assert.equal(token, env.input.value);
    bridge.onmessage({ data: JSON.stringify({ id, ok: accepted, value: accepted ? 'copied' : 'unsupported' }) });
  } };
  const request = createNativeClient(bridge);
  env.nativeCopy = token => request('copyToken', { token });
  assert.equal(await copyToken(env), true);
  assert.deepEqual(env.calls, []);
  accepted = false;
  assert.equal(await copyToken(env), true);
  assert.ok(env.calls.includes('copy'));
  await assert.rejects(request('readClipboard'), /不支持/);
});

test('隐藏、清空或重新生成后，不再回退复制过期的内容', async () => {
  const env = fixture();
  env.panel.hidden = true;
  assert.equal(await copyToken(env), false);
  env.panel.hidden = false;
  env.nativeCopy = async () => { env.input.value = 'changed'; throw new Error('interrupted'); };
  assert.equal(await copyToken(env), false);
  env.input.value = '';
  assert.equal(await copyToken(env), false);
  assert.deepEqual(env.calls, []);
});
