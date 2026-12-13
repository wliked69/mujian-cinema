import { isLoopback, isPrivateLanAddress } from '../lib/network.mjs';

function clientBase(address) {
  // Validate the literal host before WHATWG normalization (no DNS, abbreviated
  // IPv4, embedded credentials, query strings, fragments or non-root paths).
  const host = /^http:\/\/(localhost|[\d.]+|\[[\da-f:.]+\])(?::\d{1,5})?\/?$/i.exec(address)?.[1];
  const base = host && URL.canParse(address) && new URL(address);
  if (!base || base.port === '0' || !(host.toLowerCase() === 'localhost' || isLoopback(host) || isPrivateLanAddress(host))) {
    throw new Error('SCREENROOM_URL 只允许本机或可信内网的 HTTP 地址（私有 IPv4 或带方括号的 IPv6 ULA），请使用「服务与网络」中的地址。');
  }
  return base;
}

export function createClient(env = process.env) {
  const base = clientBase(env.SCREENROOM_URL || 'http://127.0.0.1:3210');
  const token = env.SCREENROOM_TOKEN?.trim();
  if (!token) throw new Error('请先在管理员后台生成令牌，并通过 SCREENROOM_TOKEN 环境变量提供。');
  return async (route, data) => {
    const url = typeof route === 'string' && route.startsWith('/api/') && new URL(route, base);
    if (!url || url.origin !== base.origin || !url.pathname.startsWith('/api/')) throw new Error('只允许调用当前服务器的 /api/ 接口。');
    const response = await fetch(url, { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(data === undefined ? {} : { method: 'POST', body: JSON.stringify(data) }), signal: AbortSignal.timeout(20000), redirect: 'error' });
    if (response.status === 401) throw new Error('AI 令牌无效、已过期或已撤销，请检查服务器地址和 SCREENROOM_TOKEN。');
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
    return result;
  };
}
export function summarizeMovies(library, query = '', limit = 50) {
  const term = String(query).toLowerCase();
  return { total: library.movies.length, movies: library.movies.filter(m => [m.title, m.originalTitle, m.cast, m.director, ...(m.genres || []), ...(m.studios || []), ...(m.series || [])].join(' ').toLowerCase().includes(term)).slice(0, Math.max(1, Math.min(100, Number(limit) || 50))).map(({ id, title, originalTitle, year, director, cast, genres, metadataGenres, studios, series, duration, rating, kind, playable }) => ({ id, title, originalTitle, year, director, cast, genres, metadataGenres, studios, series, duration, rating, kind, playable })) };
}
