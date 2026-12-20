// Measured rows, not a growing list: padding represents the unmounted rows.
// Velocity is in CSS pixels/ms. Keep a smaller reverse buffer for quick turns.
export function rowWindow({ count, columns, stride, top, height, speed, saveData = false }) {
  const rows = Math.ceil(count / columns);
  const first = Math.max(0, Math.min(rows - 1, Math.floor(-top / stride)));
  const visible = Math.max(1, Math.ceil(height / stride) + 1);
  const base = saveData ? 0.6 : 1.5;
  const lead = saveData ? height : Math.min(6000, height * 3.3 + Math.abs(speed) * 420);
  const before = Math.ceil((speed < -0.15 ? lead : height * base) / stride);
  const after = Math.ceil((speed < -0.15 ? height * base : lead) / stride);
  // A very dense grid should not create thousands of nodes just to prefetch.
  const limit = Math.max(visible, Math.floor(240 / columns));
  const start = Math.max(0, first - Math.min(before, limit));
  const end = Math.min(rows, first + visible + Math.min(after, limit));
  return { from: start * columns, to: Math.min(count, end * columns),
    above: start * stride, below: (rows - end) * stride };
}

export function createVirtualGrid({ win, container, tail, more, renderItem, prepare, covers }) {
  let items = [], key, from = 0, to = 0, frame, previousY = win.scrollY;
  let lastTime = 0, speed = 0, lastColumns = 0, lastWidth = 0;
  const nodes = new Map();
  const doc = container.ownerDocument;
  container.style.overflowAnchor = 'none';
  more.hidden = true;
  function build(start, end) {
    const template = doc.createElement('template');
    let html = '';
    for (let i=start; i<end; i++) html += renderItem(items[i], i);
    template.innerHTML = html;
    const content = template.content;
    prepare(content);
    let index = start;
    for (const el of content.children) {
      el.dataset.index = index;
      el.setAttribute('aria-posinset', index + 1);
      el.setAttribute('aria-setsize', items.length);
      nodes.set(index++, el);
    }
    return content;
  }
  function remove(index, el) {
    covers.drop(el);
    el.remove();
    nodes.delete(index);
  }
  function update(reset = false) {
    if (!items.length) return;
    const rect = container.getBoundingClientRect();
    if (!rect.width) return;
    const style = win.getComputedStyle(container);
    const columns = Math.max(1, style.gridTemplateColumns.split(/\s+/).length);
    if (!nodes.size) {
      container.append(build(0, 1));
      from = 0; to = 1;
    }
    const seed = container.firstElementChild;
    const stride = seed.getBoundingClientRect().height + (parseFloat(style.rowGap) || 0);
    if (!(stride > 0)) return;
    const range = rowWindow({ count:items.length, columns, stride, top:rect.top,
      height:win.innerHeight, speed, saveData:win.navigator.connection?.saveData });
    const width = seed.getBoundingClientRect().width;
    const changed = reset || range.from !== from || range.to !== to || lastColumns !== columns || width !== lastWidth;
    if (changed) {
      for (const [index,el] of nodes) if (index < range.from || index >= range.to) remove(index, el);
      if (!nodes.size) container.append(build(range.from, range.to));
      else {
        if (range.from < from) container.prepend(build(range.from, from));
        if (range.to > to) container.append(build(to, range.to));
      }
      from = range.from; to = range.to;
      lastColumns = columns; lastWidth = width;
      container.style.paddingTop = range.above + 'px';
      container.style.paddingBottom = range.below + 'px';
      tail.textContent = '共 ' + items.length + ' 部影片';
    }
    // Position by row; never force layout for every image on each scroll event.
    covers.update(container, width, el => rect.top + Math.floor(Number(el.dataset.index) / columns) * stride, speed);
  }
  function schedule() {
    if (frame || !items.length) return;
    frame = win.requestAnimationFrame(time => {
      frame = null;
      const delta = win.scrollY - previousY, elapsed = Math.max(16, time - lastTime);
      if (delta) speed = Math.max(-12, Math.min(12, delta / Math.min(120, elapsed)));
      else if (elapsed > 200) speed = 0;
      previousY = win.scrollY; lastTime = time;
      update();
    });
  }
  win.addEventListener('scroll', schedule, {passive:true});
  win.addEventListener('resize', schedule);
  if (win.ResizeObserver) new win.ResizeObserver(schedule).observe(container);
  return {
    refresh: schedule,
    render(next, nextKey) {
      // Keep the current box height while replacing data at a deep position.
      const currentHeight = container.offsetHeight;
      if (currentHeight && next.length) container.style.minHeight = currentHeight + 'px';
      for (const node of nodes.values()) covers.drop(node);
      nodes.clear(); container.replaceChildren();
      container.style.paddingTop = container.style.paddingBottom = '';
      items = next;
      if (key !== nextKey) speed = 0;
      key = nextKey;
      from = to = 0;
      tail.hidden = items.length <= 48;
      update(true);
      container.style.minHeight = '';
      schedule();
    }
  };
}
