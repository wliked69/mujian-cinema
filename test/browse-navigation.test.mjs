import test from 'node:test';
import assert from 'node:assert/strict';
import { setupBrowseNavigation } from '../public/browse-navigation.js';

function fixture() {
  const topButton = new EventTarget(), win = new EventTarget();
  const dialog = () => Object.assign(new EventTarget(), {
    open: false,
    close() { this.open = false; this.dispatchEvent(new Event('close')); },
  });
  const detail = dialog(), player = dialog();
  const history = {
    state: null, pushes: 0, backs: 0,
    pushState(state) { this.state = state; this.pushes++; },
    replaceState(state, _, url) { this.state = state; this.url = url; },
    back() { this.backs++; this.state = null; nav.onPop(null); },
  };
  const card = { y: 5250, getBoundingClientRect: () => ({ top: card.y - win.scrollY }) };
  const frames = new Set();
  Object.assign(win, {
    scrollY: 0, history,
    scrollTo({ top }) { this.scrollY = top; this.dispatchEvent(new Event('scroll')); },
    requestAnimationFrame(fn) { frames.add(fn); return fn; },
    cancelAnimationFrame(fn) { frames.delete(fn); },
  });
  function frame() { for (const fn of frames) fn(); frames.clear(); }
  function openDetail(id) { nav.enter(id); detail.open = true; }
  const nav = setupBrowseNavigation({ win, topButton, detail, player,
    findCard: () => card.removed ? null : card, openDetail });
  return { topButton, win, history, detail, player, card, frame, openDetail, nav };
}

test('箭头下滑后出现，单击返回页首并隐藏', () => {
  const { topButton, win } = fixture();
  assert.equal(topButton.hidden, true);
  win.scrollTo({ top: 5064 });
  assert.equal(topButton.hidden, false);
  topButton.dispatchEvent(new Event('click'));
  assert.equal(win.scrollY, 0);
  assert.equal(topButton.hidden, true);
});

test('详情刷新不重复入栈；关闭或安卓返回后恢复原位', () => {
  const { win, openDetail, history, detail, frame } = fixture();
  win.scrollTo({ top: 5064 });
  openDetail('055');
  win.scrollTo({ top: 0 });
  openDetail('055');
  assert.equal(history.pushes, 1);
  detail.close();
  frame();
  assert.equal(history.backs, 1);
  assert.equal(win.scrollY, 5064);
});

test('浏览器后退时按影片复位，覆盖展开折叠屏后浏览器自动恢复的旧高度', () => {
  const { win, openDetail, history, detail, card, frame } = fixture();
  win.scrollTo({ top: 5064 });
  openDetail('055');
  card.y = 4030;
  history.back();
  win.scrollTo({ top: 5064 });
  frame();
  assert.equal(detail.open, false);
  assert.equal(history.backs, 1);
  assert.equal(card.getBoundingClientRect().top, 186);
});

test('详情切播放器不会提前后退，原卡片已移除时回退到原高度', () => {
  const { win, openDetail, history, detail, player, card, frame } = fixture();
  win.scrollTo({ top: 1200 });
  openDetail('055');
  player.open = true;
  detail.close();
  assert.equal(history.backs, 0);
  card.removed = true;
  win.scrollTo({ top: 0 });
  player.close();
  frame();
  assert.equal(history.backs, 1);
  assert.equal(win.scrollY, 1200);
});

test('从详情切换演员或标签页不带入旧位置', () => {
  const { win, openDetail, history, detail, nav, frame } = fixture();
  win.scrollTo({ top: 1200 });
  openDetail('055');
  nav.discard('/?view=all&actor=A');
  detail.close();
  win.scrollTo({ top: 0 });
  frame();
  assert.equal(history.backs, 0);
  assert.equal(history.url, '/?view=all&actor=A');
  assert.equal(win.scrollY, 0);
});
