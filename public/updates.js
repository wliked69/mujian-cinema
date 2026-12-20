const releases = 'https://github.com/wliked69/mujian-cinema/releases';

export function setupUpdates({ api, isAdmin, toast }) {
  const $ = selector => document.querySelector(selector);
  const entry = $('.settings-entry'), tab = $('#settings-tab-network');
  const card = $('#update-card'), state = $('#update-state'), versions = $('#update-versions');
  const check = $('#update-check'), automatic = $('#update-auto'), link = $('#update-release');
  const note = $('#update-note'), time = $('#update-time');
  let sequence = 0, busy = false, last = null, timer, announced = '';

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
    note.textContent = data.error || (!data.enabled ? '已关闭自动检查，仍可手动检查。' :
      available ? '升级前请备份网站资料。幕间不会自动安装更新。' : '服务启动时检查，之后每 24 小时检查一次。仅提示，不自动安装。');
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
      automatic.disabled = check.disabled = true;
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
      if (last) render(last);
      else { check.disabled = false; state.textContent = '暂不可用'; }
      note.textContent = error.message;
    }
  }

  check.addEventListener('click', () => refresh({ action: 'check' }));
  automatic.addEventListener('change', () => refresh({ action: 'configure', enabled: automatic.checked }));
  return {
    refresh,
    heartbeat(data) { if (!busy && data && isAdmin()) render(data); },
    reset() {
      sequence++;
      clearTimeout(timer);
      last = null;
      busy = false;
      announced = '';
      badge(false);
    }
  };
}
