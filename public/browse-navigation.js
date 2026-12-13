export function setupBrowseNavigation({ win, topButton, detail, player, findCard, openDetail }) {
  const { history } = win;
  let position = null;
  let restoreFrame;

  function updateTopButton() {
    const hidden = win.scrollY < 160;
    if (topButton.hidden !== hidden) topButton.hidden = hidden;
  }
  win.addEventListener('scroll', updateTopButton, { passive: true });
  topButton.addEventListener('click', () => win.scrollTo({ top: 0 }));
  updateTopButton();

  function enter(id) {
    if (position) return; // A favorite or metadata edit can redraw the open dialog.
    win.cancelAnimationFrame(restoreFrame);
    position = { id, y: win.scrollY, offset: findCard(id)?.getBoundingClientRect().top };
    if (history.state?.cinemaDetail !== id) history.pushState({ cinemaDetail: id }, '');
  }

  function restore() {
    const { id, y, offset } = position;
    position = null;
    // Native history scroll restoration happens AFTER popstate. Re-anchor the card
    // on the next frame, when the grid also reflects any change in column count.
    restoreFrame = win.requestAnimationFrame(() => {
      const card = findCard(id);
      const top = card && offset != null ? win.scrollY + card.getBoundingClientRect().top - offset : y;
      win.scrollTo({ top: Math.max(0, top) });
    });
  }

  function onClose() {
    // The detail dialog can hand off to the player without leaving the movie.
    if (!position || detail.open || player.open) return;
    if (history.state?.cinemaDetail) history.back();
    else restore();
  }
  detail.addEventListener('close', onClose);
  player.addEventListener('close', onClose);

  function onPop(state) {
    if (position) {
      restore();
      if (detail.open) detail.close();
      if (player.open) player.close();
      return true; // Don't re-run the list route: it would discard live filters.
    }
    if (!state?.cinemaDetail) return false;
    openDetail(state.cinemaDetail);
    return true;
  }

  function discard(target) {
    win.cancelAnimationFrame(restoreFrame);
    position = null;
    if (history.state?.cinemaDetail) history.replaceState(null, '', target);
  }
  return { enter, onPop, discard };
}
