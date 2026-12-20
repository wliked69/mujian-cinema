const releases = 'https://github.com/wliked69/mujian-cinema/releases';

export function setupUpdates({ api, isAdmin, toast }) {
  const $ = selector => document.querySelector(selector);
  const entry = $('.settings-entry'), tab = $('#settings-tab-network');
  const card = $('#update-card'), state = $('#update-state'), versions = $('#update-versions');
  const check = $('#update-check'), automatic = $('#update-auto'), link = $('#update-release');
  const note = $('#update-note'), time = $('#update-time');
  const install = $('#update-install'), installNote = $('#install-note');
  let sequence = 0, busy = false, last = null, timer, announced = '', pending = '', deadline = 0;

  function waiting(target) {
    if (!pending) deadline = Date.now() + 240000;
    pending = target;
    automatic.disabled = check.disabled = install.disabled = true;
    card.dataset.state = 'installing';
    installNote.hidden = false;
    if (Date.now() < deadline) {
      timer = setTimeout(() => refresh(), 1800);
    } else {
      pending = '';
      state.textContent = '等待超时';
      installNote.textContent = '尚未确认更新结果。请查看服务管理面板，服务启动后刷新本页。';
      check.disabled = false;
    }
  }

  function badge(available) {
    entry.toggleAttribute('data-has-update', available);
    tab.toggleAttribute('data-has-update', available);
    entry.setAttribute('aria-label', available ? '设置，有网站新版本' : '设置');
  }

  function render(data) {
    if (!isAdmin()) return;
    clearTimeout(timer);
    last = data;
    const available = data.status === 'available';
    badge(available);
    card.dataset.state = data.error ? 'error' : data.status;
    const label = { available: '发现新版本', current: '已是最新版本', ahead: '本机版本较新', unknown: '尚未检查' };
    state.textContent = data.checking ? '检查中…' : data.error ? '检查失败' : label[data.status];
    versions.textContent = '当前版本 v' + data.currentVersion +
      (data.latestVersion ? (data.error ? '  ·  上次获取的正式版 v' : '  ·  GitHub 正式版 v') + data.latestVersion : '');
    automatic.checked = data.enabled;
    automatic.disabled = busy;
    check.disabled = busy || data.checking;
    check.textContent = data.checking ? '检查中…' : '立即检查';
    time.textContent = data.checkedAt ? '上次检查：' + new Date(data.checkedAt).toLocaleString('zh-CN', { hour12: false }) : '';
    note.textContent = data.error || (data.enabled ? '启动后及每 24 小时检查一次。只有点击「立即更新」才会安装。' :
      '已关闭自动检查，仍可手动检查。');
    const status = data.installation || {};
    const canInstall = available && data.canInstall && data.installable && !data.error && !data.checking;
    install.disabled = !canInstall || busy;
    install.textContent = '立即更新';
    installNote.hidden = !available;
    installNote.textContent = canInstall ? '点击后将下载并校验新版，备份网站程序和片库数据库，然后短暂重启。请先结束播放。' :
      '该版本暂不可一键安装，请检查更新或查看 GitHub 发布页。';
    if (status.phase === 'downloading' || status.phase === 'restarting') {
      state.textContent = '更新中';
      install.textContent = '更新中…';
      installNote.textContent = status.phase === 'restarting' ? '正在备份和重启，请勿关闭服务器。' :
        '正在下载并校验 v' + status.target + '，请勿关闭服务器。';
      waiting(status.target);
      return;
    }
    if (pending && data.currentVersion === pending && status.phase === 'installed') {
      pending = '';
      try { sessionStorage.setItem('mujian:updated','yes'); } catch {}
      location.reload();
      return;
    }
    pending = '';
    if (status.phase === 'failed' || status.phase === 'rolledBack') {
      state.textContent = status.phase === 'failed' ? '更新未完成' : '已恢复旧版';
      installNote.hidden = false;
      installNote.textContent = status.error || '新版未能完成安装，已恢复原服务。请检查磁盘、文件权限与网络。';
    } else if (status.phase === 'installed' && !available) {
      installNote.hidden = false;
      if (!data.checking && !data.error && data.status === 'unknown') state.textContent = '更新成功';
      installNote.textContent = '已更新至 v' + data.currentVersion + '。上次备份：backups/' + status.backup;
    }
    const tag = data.releaseUrl?.slice((releases + '/tag/').length);
    link.href = data.releaseUrl?.startsWith(releases + '/tag/') && /^v?\d+\.\d+\.\d+$/i.test(tag) ? data.releaseUrl : releases;
    link.textContent = available ? '查看新版 v' + data.latestVersion + ' ↗' : 'GitHub 发布页 ↗';
    if (available && !data.error && data.enabled && announced !== data.latestVersion) {
      announced = data.latestVersion;
      toast('幕间 v' + data.latestVersion + ' 已发布，可在「设置 → 服务与网络」查看');
    }
    if (data.checking && !busy) timer = setTimeout(() => refresh(), 2500);
  }

  async function refresh(input) {
    if (!isAdmin() || busy) return;
    const request = ++sequence;
    clearTimeout(timer);
    if (input) {
      busy = true;
      automatic.disabled = check.disabled = install.disabled = true;
      if (input.action === 'install') {
        state.textContent = '正在请求更新';
        install.textContent = '更新中…';
      }
      if (input.action === 'check') {
        state.textContent = check.textContent = '检查中…';
        note.textContent = '正在连接 GitHub…';
      }
    }
    try {
      const result = await api('/api/admin/updates', input);
      if (request !== sequence || !isAdmin()) return;
      busy = false;
      render(result);
      if (input?.action === 'configure') toast(result.enabled ? '已开启自动检查' : '已关闭自动检查');
      if (result.cached && !result.error) toast('刚刚已检查，显示最近结果');
    } catch (error) {
      if (request !== sequence || !isAdmin()) return;
      busy = false;
      if (pending) {
        state.textContent = '正在重连';
        installNote.textContent = '服务器正在备份和重启，连接恢复后会自动刷新…';
        waiting(pending);
        return;
      }
      if (last) render(last);
      else { check.disabled = false; state.textContent = '暂不可用'; }
      note.textContent = error.message;
    }
  }

  install.addEventListener('click', () => {
    if (!install.disabled && last?.installable && isAdmin()) {
      void refresh({ action: 'install', confirm: true, target: last.latestVersion });
    }
  });
  check.addEventListener('click', () => refresh({ action: 'check' }));
  automatic.addEventListener('change', () => refresh({ action: 'configure', enabled: automatic.checked }));
  return {
    refresh,
    heartbeat(data) { if (!busy && !pending && data && isAdmin()) render(data); },
    reset() {
      sequence++;
      clearTimeout(timer);
      last = null;
      pending = '';
      busy = false;
      announced = '';
      badge(false);
    }
  };
}
