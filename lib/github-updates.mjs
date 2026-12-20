// A read-only check against the website's public GitHub release. Never use
// per-library URLs, API tokens or remote download links for this request.
const repo = 'wliked69/mujian-cinema';
const releases = 'https://github.com/' + repo + '/releases';
const endpoint = 'https://api.github.com/repos/' + repo + '/releases/latest';
const hour = 3600000;
const day = 24 * hour;
const maxBytes = 1024 * 1024;

function versionParts(value) {
  if (typeof value !== 'string' || !/^v?(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/i.test(value)) return null;
  return value.replace(/^v/i, '').split('.').map(Number);
}

export function compareVersions(left, right) {
  const a = versionParts(left), b = versionParts(right);
  if (!a || !b) return null;
  return Math.sign(a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
}

async function releaseInfo(response, currentVersion) {
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw Error();
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > maxBytes) throw Error();
    chunks.push(chunk);
  }
  const info = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const tag = info?.tag_name;
  const order = compareVersions(tag, currentVersion);
  if (info?.draft !== false || info?.prerelease !== false || order === null) return null;
  return {
    latestVersion: tag.replace(/^v/i, ''),
    status: order > 0 ? 'available' : order < 0 ? 'ahead' : 'current',
    releaseUrl: releases + '/tag/' + tag,
    publishedAt: typeof info.published_at === 'string' && Number.isFinite(Date.parse(info.published_at))
      ? new Date(info.published_at).toISOString() : null
  };
}

export function createUpdateChecker({ version, enabled = true, fetcher = fetch, now = Date.now }) {
  let started = false, closed = false, timer, task, controller;
  let last = null, checkedAt = null, error = '', etag = '', retryAt = 0, manualAt = 0;
  const snapshot = () => ({
    currentVersion: version, enabled, checking: !!task || (started && enabled && !closed && !checkedAt), checkedAt, error,
    status: 'unknown', releaseUrl: releases, ...last
  });

  function schedule() {
    clearTimeout(timer);
    if (!started || closed || !enabled || task) return;
    const delay = Math.max(error ? hour : day, retryAt - now());
    timer = setTimeout(() => void check(false), delay);
    timer.unref();
  }

  async function run(signal) {
    const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'Mujian-Cinema' };
    if (etag) headers['If-None-Match'] = etag;
    try {
      const res = await fetcher(endpoint, { headers, credentials: 'omit', redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]) });
      if (signal.aborted) return;
      if (res.status === 304 && last) {
        error = '';
      } else if (res.status === 200) {
        const info = await releaseInfo(res, version);
        if (signal.aborted) return;
        if (!info) {
          error = '未识别到有效的网站正式版，请查看 GitHub 发布页。';
          return;
        }
        last = info;
        const tag = res.headers.get('etag') || '';
        etag = /^(?:W\/)?"[!-~]{1,200}"$/.test(tag) ? tag : '';
        error = '';
      } else {
        await res.body?.cancel();
        if (res.status === 403 || res.status === 429) {
          const seconds = Number(res.headers.get('retry-after')) || 0;
          const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000 || 0;
          retryAt = Math.min(now() + day, Math.max(now() + Math.max(60, seconds) * 1000, reset));
          error = 'GitHub 暂时限制了请求，请稍后再试。';
        } else if (res.status === 404) {
          error = '暂未找到可访问的正式版，请查看 GitHub 发布页。';
        } else {
          error = 'GitHub 服务暂不可用，请稍后再试。';
        }
      }
    } catch {
      if (!signal.aborted) error = '检查失败，请确认服务器能连接 GitHub 后重试。';
    } finally {
      if (!signal.aborted) checkedAt = new Date(now()).toISOString();
    }
  }

  function check(manual = true) {
    if (task) return task;
    if (closed || (!enabled && !manual)) return Promise.resolve(snapshot());
    if (now() < retryAt || (manual && now() < manualAt)) {
      return Promise.resolve({ ...snapshot(), cached: true });
    }
    if (manual) manualAt = now() + 60000;
    clearTimeout(timer);
    controller = new AbortController();
    task = run(controller.signal).then(() => {
      task = null;
      controller = null;
      schedule();
      return snapshot();
    });
    return task;
  }

  return {
    snapshot, check,
    start(delayMs = 0) {
      if (started || closed) return;
      started = true;
      if (!enabled) return;
      if (delayMs > 0) {
        timer = setTimeout(() => void check(false), delayMs);
        timer.unref();
      } else void check(false);
    },
    setEnabled(value) {
      if (value === enabled) return;
      enabled = value;
      if (!enabled) {
        clearTimeout(timer);
        controller?.abort();
      } else if (started && !closed) {
        if (!checkedAt && !task) void check(false);
        else schedule();
      }
    },
    close() {
      closed = true;
      clearTimeout(timer);
      controller?.abort();
    }
  };
}
