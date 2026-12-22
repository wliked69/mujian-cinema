export function setupAutoImport({ api, isAdmin, toast, onUpdate }) {
  const dialog = document.querySelector('#preferences-dialog');
  const enabled = document.querySelector('#auto-import-enabled');
  const interval = document.querySelector('#auto-import-interval');
  const status = document.querySelector('#auto-import-status');
  const endpoint = '/api/admin/auto-import';
  const visible = () => isAdmin() && dialog.open && !document.querySelector('#settings-sources').hidden &&
    !document.querySelector('#panel-nas').hidden;
  let timer, revision = 0, saving = false;
  const time = stamp => new Date(stamp).toLocaleTimeString('zh-CN', { hour12: false });

  function paint(settings) {
    enabled.checked = settings.enabled;
    interval.value = String(settings.intervalMinutes);
    enabled.disabled = interval.disabled = false;
    const { folders, running, waiting, last, nextAt } = settings;
    const lines = [];
    if (!settings.enabled) lines.push('已关闭，仍可手动扫描。');
    else if (!folders) lines.push('已开启，请在下方添加本地或 NAS 文件夹。');
    else {
      lines.push(running ? '正在检查 ' + folders + ' 个来源' : '已开启 · ' + folders + ' 个来源');
      if (waiting) lines.push(waiting + ' 个视频等待稳定');
      if (nextAt) lines.push('下次检查 ' + time(nextAt));
      if (last) {
        lines.push(last.error || ('上次 ' + time(last.at) + '：新增 ' + last.added + ' 部，剧集 ' + last.episodes + ' 集'));
        if (last.failures) lines.push(last.failures + ' 个来源检查失败，请检查 NAS 连接和目录权限');
        if (last.warnings) lines.push(last.warnings + ' 条读取警告');
      }
    }
    status.textContent = lines.join(' · ');
    onUpdate(settings.updatedAt);
  }

  async function refresh() {
    clearTimeout(timer);
    if (saving || !visible()) return;
    const request = ++revision;
    try {
      const settings = await api(endpoint);
      if (request === revision && visible()) {
        paint(settings);
        if (settings.enabled) timer = setTimeout(refresh, 5000);
      }
    } catch (error) {
      if (request === revision && visible()) {
        status.textContent = error.message;
        timer = setTimeout(refresh, 10000);
      }
    }
  }

  async function save() {
    if (!visible() || saving) return;
    const request = ++revision;
    clearTimeout(timer);
    saving = true;
    enabled.disabled = interval.disabled = true;
    status.textContent = '正在保存…';
    try {
      const result = await api(endpoint, { enabled: enabled.checked, intervalMinutes: Number(interval.value) });
      if (request !== revision) return;
      paint(result);
      if (result.enabled && visible()) timer = setTimeout(refresh, 3000);
    } catch (error) {
      if (request !== revision) return;
      toast(error.message);
      timer = setTimeout(refresh, 0);
    } finally {
      if (request === revision) saving = false;
    }
  }

  enabled.addEventListener('change', save);
  interval.addEventListener('change', save);
  return { refresh, reset() {
    clearTimeout(timer);
    revision++;
    saving = false;
    enabled.checked = false;
    enabled.disabled = interval.disabled = true;
    status.textContent = '正在读取设置…';
  } };
}
