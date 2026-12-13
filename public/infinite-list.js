// The API already returns the visible library. Only build cards as they come into view.
export function createInfiniteList({ container, tail, more, batchSize, unit, renderItem, prepare, margin }) {
  let items = [], shown = 0, key, observer;
  const Observer = globalThis.IntersectionObserver;

  function append(count = batchSize, replace = false) {
    observer?.disconnect();
    observer = null;
    const batch = items.slice(shown, shown + count);
    const template = container.ownerDocument.createElement('template');
    template.innerHTML = batch.map(renderItem).join('');
    prepare?.(template.content);
    if (replace) container.replaceChildren(template.content);
    else container.append(template.content);
    shown += batch.length;

    const remaining = shown < items.length;
    more.hidden = !remaining || !!Observer;
    tail.hidden = items.length <= batchSize || (remaining && !Observer);
    tail.textContent = remaining ? `已显示 ${shown} / ${items.length} ${unit}` : `已显示全部 ${items.length} ${unit}`;
    if (!remaining || !Observer) return;

    // Re-observe even if the last batch didn't fill the viewport. Ignore delayed
    // notifications from previous batches or from a different filter/library.
    const next = new Observer(entries => {
      if (observer === next && entries[entries.length - 1].isIntersecting) append();
    }, { rootMargin: margin, scrollMargin: margin });
    observer = next;
    observer.observe(tail);
  }

  more.addEventListener('click', () => append());
  return {
    render(nextItems, nextKey) {
      // A favorite or playback update should not collapse a long list to page one.
      const limit = key === nextKey ? Math.max(shown, batchSize) : batchSize;
      items = nextItems;
      key = nextKey;
      shown = 0;
      append(limit, true);
    },
  };
}
