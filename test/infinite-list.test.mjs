import test from 'node:test';
import assert from 'node:assert/strict';
import { createInfiniteList } from '../public/infinite-list.js';

function fixture(t, batchSize = 48, supported = true) {
  const previous = globalThis.IntersectionObserver;
  const observers = [];
  class Observer {
    constructor(callback) { this.notify = callback; observers.push(this); }
    observe(target) { this.target = target; }
    disconnect() { this.disconnected = true; }
    intersect(isIntersecting = true) { this.notify([{ isIntersecting }]); }
  }
  globalThis.IntersectionObserver = supported ? Observer : undefined;
  t.after(() => {
    if (previous === undefined) delete globalThis.IntersectionObserver;
    else globalThis.IntersectionObserver = previous;
  });
  const tail = {}, more = { addEventListener(name, handler) { this[name] = handler; } };
  const batches = [], starts = [], indices = [];
  const container = {
    ownerDocument: {
      createElement(tag) {
        assert.equal(tag, 'template');
        return { set innerHTML(html) { this.content = html ? html.split(',').slice(0, -1) : []; } };
      },
    },
    replaceChildren(content) { this.cards = content; },
    append(content) { this.cards.push(...content); },
  };
  const list = createInfiniteList({
    container, tail, more, batchSize, unit: '项', margin: '100px',
    renderItem(item, index) { indices.push(index); return item + ','; },
    prepare(cards, replace) { starts.push(replace); batches.push(cards.length); },
  });
  return { list, container, tail, more, batches, starts, indices, latest: () => observers.at(-1) };
}

const rows = (count, prefix = 'm') => Array.from({ length: count }, (_, i) => prefix + i);

test('影片按 48 部追加，只初始化新增卡片，抵达末尾停止且无重复', t => {
  const { list, container, tail, more, batches, starts, indices, latest } = fixture(t);
  const movies = rows(119);
  list.render(movies, 'all');
  const first = latest();
  assert.equal(first.target, tail);
  assert.equal(more.hidden, true);
  assert.equal(tail.hidden, false);
  first.intersect(false);
  assert.equal(container.cards.length, 48);
  first.intersect();
  assert.equal(first.disconnected, true);
  assert.equal(container.cards.length, 96);
  first.intersect();
  assert.equal(container.cards.length, 96);
  latest().intersect();
  latest().intersect();
  assert.equal(latest().disconnected, true);
  assert.deepEqual(batches, [48, 48, 23]);
  assert.deepEqual(starts, [true, false, false]);
  assert.deepEqual(indices, movies.map((_, i) => i));
  assert.deepEqual(container.cards, movies);
  assert.equal(tail.textContent, '已显示全部 119 项');
});

test('资料刷新保留浏览深度，切换筛选和片库时丢弃旧回调、注销清空', t => {
  const { list, container, tail, more, latest } = fixture(t);
  list.render(rows(160), 'all');
  latest().intersect();
  list.render(rows(160, 'updated'), 'all');
  assert.deepEqual(container.cards, rows(96, 'updated'));
  const old = latest();
  list.render(rows(110, 'filter'), 'search');
  old.intersect();
  assert.deepEqual(container.cards, rows(48, 'filter'));
  latest().intersect();
  assert.deepEqual(container.cards, rows(96, 'filter'));
  list.render(rows(48, 'new'), 'other');
  assert.deepEqual(container.cards, rows(48, 'new'));
  assert.ok(tail.hidden && more.hidden);
  list.render(rows(150), 'all');
  list.render([], null);
  latest().intersect();
  assert.deepEqual(container.cards, []);
  assert.ok(tail.hidden && more.hidden);
});

test('演员列表独立追加及搜索，不影响影片滚动', t => {
  const movies = fixture(t), actors = fixture(t, 24);
  movies.list.render(rows(130), 'all');
  actors.list.render(rows(70, 'a'), 'actors');
  assert.equal(actors.container.cards.length, 24);
  actors.latest().intersect();
  assert.equal(actors.container.cards.length, 48);
  assert.equal(movies.container.cards.length, 48);
  actors.list.render(rows(5, 's'), 'search');
  movies.latest().intersect();
  assert.deepEqual(actors.container.cards, rows(5, 's'));
  assert.equal(movies.container.cards.length, 96);
});

test('缺少 IntersectionObserver 的旧浏览器仍能点按钮查看全部', t => {
  const { list, container, tail, more } = fixture(t, 24, false);
  list.render(rows(26), 'all');
  assert.equal(more.hidden, false);
  assert.equal(tail.hidden, true);
  more.click();
  assert.deepEqual(container.cards, rows(26));
  assert.equal(more.hidden, true);
  assert.equal(tail.hidden, false);
});
