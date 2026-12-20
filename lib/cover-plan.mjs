import { mirrorInfo } from './cover-mirror.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { coverValidator } from './cover-cache.mjs';
import { cardTag, cardWidth } from './card-variants.mjs';
import { movieAccess } from './library-access.mjs';
import { within } from './scanner.mjs';

// One authenticated, no-store validation per group of cards. Never accept
// client filenames, URLs, cache keys or source IDs as authorization.
export async function coverPlan(input, actor, state, coversDir, covers) {
  const ids = input?.ids;
  if (!actor.session || !Array.isArray(ids) || ids.length > 48 ||
      ids.some(id => typeof id !== 'string' || !id || id.length > 160)) throw new Error('封面请求无效。');
  const allow = movieAccess(actor.user, state.libraries);
  const width = cardWidth(input.width);
  const wanted = new Set(ids), movies = [];
  for (const movie of state.movies) {
    if (wanted.delete(movie.id) && allow(movie)) movies.push(movie);
    if (!wanted.size) break;
  }
  const namespace = createHash('sha256').update(JSON.stringify([actor.user.id, actor.session.id,
    actor.session.createdAt, actor.user.authVersion])).digest('base64url');
  const unsafeDirectory = await fs.lstat(coversDir).then(s=>!s.isDirectory() || s.isSymbolicLink()).catch(e=>e.code!=='ENOENT');
  async function inspect(movie) {
    try {
      let file, url;
      if (unsafeDirectory && !movie.posterFile) return null;
      const mirror = mirrorInfo(movie);
      if (mirror) {
        // Never wait for an external image inside a batch. Each missing
        // original is acquired independently, in the viewer's current order.
        file = path.join(coversDir, mirror.name);
        url = mirror.route;
      } else if (movie.posterFile) {
        file = await fs.realpath(movie.posterFile);
        if (!within(movie.rootPath, file)) return null;
        url = '/media/' + encodeURIComponent(movie.id) + '/poster';
      } else {
        const m = /^\/media\/covers\/([a-z0-9_-]+)\.(jpg|jpeg|png|webp)(?:[?#]|$)/i.exec(movie.poster);
        if (!m) return null;
        file = path.join(coversDir, m[1] + '.' + m[2].toLowerCase());
        url = '/media/covers/' + m[1] + '.' + m[2];
      }
      const endpoint = url + (mirror ? '&' : '?') + 'thumb=card&fmt=webp&w=' + width;
      const stat = await fs.lstat(file).catch(error => {
        if (mirror && error.code === 'ENOENT') return null;
        throw error;
      });
      if (!stat) return {id:movie.id, cold:true, url:endpoint};
      if (!stat.isFile() || !stat.size) return null;
      const key = coverValidator(file, stat, true);
      return { id: movie.id, tag: cardTag(key, width), tiny: await covers.preview(key),
        url: endpoint };
    } catch { return null; }
  }
  const cards = [];
  for (let i = 0; i < movies.length; i += 8) {
    cards.push(...await Promise.all(movies.slice(i, i+8).map(inspect)));
  }
  return { namespace, viewer: actor.user.id, cards: cards.filter(Boolean) };
}
