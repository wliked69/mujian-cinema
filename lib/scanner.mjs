import fs from 'node:fs/promises';
import path from 'node:path';
import { uid, clean, releaseDate, actorProfiles } from './catalog.mjs';
import { names } from './facts.mjs';
import { probeDuration, durationLabel, validDuration } from './duration.mjs';

export const VIDEO = new Set(['.mp4', '.mkv', '.avi', '.mov', '.m4v', '.webm', '.ts', '.mts', '.m2ts', '.mpg', '.mpeg']);
const IMAGES = ['jpg', 'jpeg', 'png', 'webp'];
const decode = s => clean(s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
export function parseNfo(xml) {
  const read = tag => { const match = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i')); return match ? decode(match[1]) : ''; };
  const setBlock = xml.match(/<set(?:\s[^>]*)?>([\s\S]*?)<\/set>/i)?.[1] || '';
  const setName = setBlock.match(/<name(?:\s[^>]*)?>([\s\S]*?)<\/name>/i)?.[1] || setBlock.replace(/<overview(?:\s[^>]*)?>[\s\S]*?<\/overview>/gi, '');
  const actors = [...xml.matchAll(/<actor(?:\s[^>]*)?>([\s\S]*?)<\/actor>/gi)].map(m => ({ name: decode(m[1].match(/<name[^>]*>([\s\S]*?)<\/name>/i)?.[1] || ''), photo: decode(m[1].match(/<thumb[^>]*>([\s\S]*?)<\/thumb>/i)?.[1] || '') }));
  return { title: read('title'), originalTitle: read('originaltitle'), year: Number(read('year')) || Number(releaseDate(read('premiered') || read('releasedate')).slice(0, 4)) || null,
    releaseDate: releaseDate(read('premiered') || read('releasedate')), actors: actorProfiles(actors),
    overview: read('plot'), director: read('director'), country: read('country'), duration: read('runtime') ? `${read('runtime')} 分钟` : '',
    rating: Math.min(10, Math.max(0, Number(read('rating')) || 0)) || null,
    genres: [...xml.matchAll(/<genre(?:\s[^>]*)?>([\s\S]*?)<\/genre>/gi)].map(m => decode(m[1])).filter(Boolean),
    cast: [...xml.matchAll(/<actor[^>]*>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/actor>/gi)].map(m => decode(m[1])).join(' / '),
    studios: names([...xml.matchAll(/<studio(?:\s[^>]*)?>([\s\S]*?)<\/studio>/gi)].map(m => decode(m[1]))),
    series: names(read('series') || decode(setName)),
  };
}
export function inferName(filename) {
  const raw = path.basename(filename, path.extname(filename));
  const yearMatch = raw.match(/(?:^|[.\s_([\-])((?:19|20)\d{2})(?=$|[.\s_)\]\-])/);
  let title = yearMatch ? raw.slice(0, yearMatch.index) : raw;
  title = title.replace(/[._]/g, ' ').replace(/\b(2160p|1080p|720p|bluray|web-?dl|webrip|x26[45]|h26[45]|hevc|remux)\b[\s\S]*$/i, '').replace(/[\s([\-]+$/, '').trim();
  return { title: title || raw, year: yearMatch ? Number(yearMatch[1]) : null };
}
export function within(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function localActorPhotos(directory, actors = []) {
  const photos = [];
  if (!directory.photos.size) return photos;
  for (const actor of actors) {
    const safe = actor.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
    const filePath = [safe, safe.replace(/ /g, '_')]
      .flatMap(name => IMAGES.map(ext => directory.photos.get((name + '.' + ext).toLowerCase())))
      .find(Boolean);
    if (filePath) photos.push({ name: actor.name, filePath });
  }
  return photos;
}

// The directory listing supplies artwork candidates. Never open or hash a video
// just to find out whether it changed. Limit concurrent metadata calls on NAS.
const fileStamp = stat => stat.size + ':' + stat.mtimeMs;
const SCAN_VERSION = 1;
export async function scanDirectory(source, onProgress = () => {}, {
  previous = new Map(), fullScan = false, probe = probeDuration, acceptNew, signal,
} = {}) {
  if (!path.isAbsolute(source.path)) throw new Error('请填写已挂载盘符的绝对路径，或 Windows UNC 共享路径。');
  const root = await fs.realpath(source.path);
  const identityRoot = path.isAbsolute(source.identityRootPath || '') ? source.identityRootPath : root;
  const identityPath = target => path.join(identityRoot, path.relative(root, target));
  if (!(await fs.stat(root)).isDirectory()) throw new Error('所选路径不是文件夹。');
  if (root === path.parse(root).root && !/^\\\\(?![?.]\\)[^\\]+\\[^\\]+/.test(root)) throw new Error('请选具体的电影文件夹，不要扫描整个磁盘根目录。');
  const warnings = [], singles = [], series = new Map();
  const stats = { skipped: 0, probed: 0 };
  // Append-only discovery: an episode has its own file ID, not the show's ID.
  const known = acceptNew && new Set(previous.keys());
  if (known) for (const m of previous.values()) for (const e of m.episodes || []) known.add(e.id);
  let filesSeen = 0, folders = 0, found = 0;
  const progress = () => onProgress({ found, folders, ...stats });

  // Shared movie.nfo files are stat'ed and parsed at most once per scan.
  async function sidecar(filename) {
    const info = { filename, key: '', data: null, failed: false };
    try { info.stat = await fs.stat(filename); info.key = [filename, fileStamp(info.stat)]; }
    catch { info.failed = true; warnings.push('无法读取 NFO：' + path.basename(filename)); }
    return info;
  }
  async function readMetadata(info) {
    if (!info || info.failed || info.stat.size > 2_000_000) return {};
    if (!info.data) {
      try { info.data = parseNfo(await fs.readFile(info.filename, 'utf8')); }
      catch { info.failed = true; warnings.push('无法读取 NFO：' + path.basename(info.filename)); }
    }
    return info.data || {};
  }
  async function visit(dir, depth, group) {
    signal?.throwIfAborted();
    if (depth > 12) { warnings.push('已跳过超过 12 层的目录'); return; }
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); }
    catch {
      if (dir === root) throw new Error('无法读取目录，请检查 NAS 连接和当前 Windows 账户权限。');
      if (!acceptNew && [...previous.values()].some(m => (m.episodes || [m]).some(e => within(dir, e.filePath)))) {
        throw new Error('无法读取已有影片的子目录，已保留原片库：' + path.basename(dir));
      }
      warnings.push('无法读取子目录：' + path.basename(dir)); return;
    }
    folders++;
    const names = new Map(entries.filter(e => e.isFile()).map(e => [e.name.toLowerCase(), e.name]));
    const find = candidates => {
      for (const c of candidates) if (names.has(c.toLowerCase())) return path.join(dir, names.get(c.toLowerCase()));
      return '';
    };
    const directoryPoster = find(IMAGES.flatMap(ext => ['poster.' + ext, 'folder.' + ext, 'cover.' + ext]));
    const backdropFile = find(IMAGES.flatMap(ext => ['fanart.' + ext, 'backdrop.' + ext]));
    const directory = { photos: new Map(), photoKey: '' };
    if (depth === 2) {
      group = { folder: dir, directory, files: [] };
      series.set(dir, group);
    }
    const videos = [], subdirs = [], nfos = new Map();
    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.name.startsWith('.') || entry.name.startsWith('@') || entry.name === '$RECYCLE.BIN' || entry.name === 'System Volume Information') continue;
      if (entry.isDirectory()) { subdirs.push(path.join(dir, entry.name)); continue; }
      if (!entry.isFile()) continue;
      if (++filesSeen > 100000) throw new Error('目录文件过多（超过 100000），请缩小扫描目录。');
      if (VIDEO.has(path.extname(entry.name).toLowerCase())) videos.push(entry.name);
    }
    if (found + videos.length > 20000) throw new Error('单个来源最多导入 20000 个视频，请拆分片库。');
    const target = group ? group.files : singles;
    const before = target.length;
    for (let i = 0; i < videos.length; i += 12) {
      signal?.throwIfAborted();
      const batch = await Promise.all(videos.slice(i, i + 12).map(async filename => {
        const filePath = path.join(dir, filename), base = path.parse(filename).name;
        const id = uid(source.id + ':' + identityPath(filePath));
        if (known?.has(id)) { stats.skipped++; return null; }
        let stat;
        try { stat = await fs.stat(filePath); }
        catch (error) {
          if (!acceptNew) throw error;
          // A NAS client may still hold a new file exclusively or rename it.
          warnings.push('暂时无法读取新视频：' + filename);
          return null;
        }
        if (acceptNew && (!stat.isFile() || !acceptNew(id, fileStamp(stat), stat.size))) return null;
        const nfoPath = find([base + '.nfo', 'movie.nfo']);
        if (nfoPath && !nfos.has(nfoPath)) nfos.set(nfoPath, sidecar(nfoPath));
        const posterFile = find(IMAGES.flatMap(ext => [base + '-poster.' + ext, base + '.' + ext])) || directoryPoster;
        return { id, filePath, directory, nfo: await nfos.get(nfoPath),
          videoStamp: fileStamp(stat), fileModifiedAt: stat.mtime.toISOString(), posterFile, backdropFile };
      }));
      target.push(...batch.filter(Boolean));
      found += batch.length;
      if (found % 100 < batch.length) progress();
    }
    const hasVideo = target.length !== before;
    for (const subdir of subdirs) await visit(subdir, depth + 1, group);
    if (!hasVideo && !(depth === 2 && group.files.length)) return;
    if (depth === 2) {
      const show = find(['tvshow.nfo']);
      group.nfo = show ? await sidecar(show) : null;
    }
    const actorDir = entries.find(e => e.isDirectory() && !e.isSymbolicLink() && e.name.toLowerCase() === '.actors');
    if (actorDir) {
      try {
        const photosDir = await fs.realpath(path.join(dir, actorDir.name));
        if (within(root, photosDir)) {
          for (const image of await fs.readdir(photosDir, { withFileTypes: true })) {
            if (image.isFile() && IMAGES.includes(path.extname(image.name).slice(1).toLowerCase())) {
              directory.photos.set(image.name.toLowerCase(), path.join(photosDir, image.name));
            }
          }
          directory.photoKey = uid(JSON.stringify([...directory.photos.values()].sort()));
        }
      } catch { warnings.push('无法读取演员照片：' + path.basename(dir)); }
    }
  }

  async function buildVideo(file, old) {
    const { filePath, id, videoStamp, fileModifiedAt, posterFile, backdropFile } = file;
    const filename = path.basename(filePath);
    let inferred = inferName(filename);
    if (/^(movie|video|index|正片)$/i.test(inferred.title)) inferred = inferName(path.basename(path.dirname(filePath)) + '.mp4');
    const nfo = await readMetadata(file.nfo);
    const rel = path.relative(root, filePath).split(path.sep);
    const folderGenre = clean(rel.length >= 2 ? rel[0] : path.basename(root), 40) || '未分类';
    // Older standalone movies have only a modification time. Legacy episode
    // records have neither size nor a per-file time, so measure them once.
    const unchanged = !fullScan && old?.filePath === filePath && old.id === id &&
      (old.videoStamp ? old.videoStamp === videoStamp : old.fileModifiedAt === fileModifiedAt);
    signal?.throwIfAborted();
    const durationSeconds = unchanged ? old.durationSeconds ?? null : await probe(filePath);
    if (unchanged) stats.skipped++; else stats.probed++;
    return { id, sourceId: source.id, kind: 'local', filePath, rootPath: root, fileModifiedAt, videoStamp,
      title: nfo.title || inferred.title, originalTitle: nfo.originalTitle || '', year: nfo.year || inferred.year,
      overview: nfo.overview || '来自你的本地片库。添加同名 NFO 文件，即可显示剧情、导演与演职人员。',
      genres: nfo.genres || [], genreModel: 2, folderCategory: source.category || folderGenre, metadataGenres: nfo.genres || [],
      rating: nfo.rating || null, durationSeconds, duration: durationLabel(durationSeconds) || nfo.duration || '', releaseDate: nfo.releaseDate || '',
      actorPhotoFiles: localActorPhotos(file.directory, nfo.actors), actors: nfo.actors || [], director: nfo.director || '', cast: nfo.cast || '',
      country: nfo.country || '', studios: nfo.studios || [], series: nfo.series || [], posterFile, backdropFile, streams: [] };
  }
  async function buildSeries(group, old) {
    const show = await readMetadata(group.nfo);
    const previousEpisodes = new Map((old?.episodes || []).map(e => [e.id, e]));
    const entries = [];
    for (const file of group.files) {
      entries.push(await buildVideo(file, previousEpisodes.get(file.id) || previous.get(file.id)));
      if (entries.length % 10 === 0) progress();
    }
    const first = entries[0], episodes = entries.map((e, i) => ({ id: e.id, title: (i + 1) + '. ' + path.parse(e.filePath).name,
      filePath: e.filePath, rootPath: root, videoStamp: e.videoStamp, durationSeconds: e.durationSeconds, duration: e.duration }));
    const durationSeconds = episodes.every(e => validDuration(e.durationSeconds)) ? episodes.reduce((n, e) => n + e.durationSeconds, 0) : null;
    const fileModifiedAt = entries.map(e => e.fileModifiedAt).sort().at(-1);
    const { videoStamp, ...base } = first;
    return { ...base, ...show, title: show.title || path.basename(group.folder), mediaType: 'tv', episodes, fileModifiedAt,
      durationSeconds, duration: durationLabel(durationSeconds),
      genres: show.genres?.length ? show.genres : first.genres, metadataGenres: show.genres?.length ? show.genres : first.metadataGenres,
      actorPhotoFiles: [...new Map([...entries.flatMap(e => e.actorPhotoFiles), ...localActorPhotos(group.directory, show.actors)].map(a => [a.name, a])).values()],
      actors: show.actors?.length ? show.actors : actorProfiles(entries.flatMap(e => e.actors)), cast: show.cast || [...new Set(entries.flatMap(e => names(e.cast)))].join(' / ') };
  }

  await visit(root, 0);
  progress();
  const movies = [];
  async function collect(files, group) {
    const id = group ? uid(source.id + ':tv:' + identityPath(group.folder)) : files[0].id;
    const old = previous.get(id);
    const scanKey = uid(JSON.stringify([SCAN_VERSION, root, source.category || '', group?.nfo?.key, group?.directory.photoKey,
      files.map(f => [f.id, f.videoStamp, f.nfo?.key, f.posterFile, f.backdropFile, f.directory.photoKey])]));
    if (!fullScan && old?.kind === 'local' && old.sourceId === source.id && old.scanKey === scanKey) {
      stats.skipped += files.length;
      movies.push(old);
    } else {
      const movie = group ? await buildSeries(group, old) : await buildVideo(files[0], old);
      movie.id = id;
      movie.addedAt = old?.addedAt || new Date().toISOString();
      if (!group?.nfo?.failed && !files.some(f => f.nfo?.failed)) movie.scanKey = scanKey;
      movies.push(movie);
    }
    if (movies.length % 10 === 0) progress();
  }
  for (const file of singles) await collect([file]);
  for (const group of series.values()) {
    if (!group.files.length) continue;
    group.files.sort((a, b) => a.filePath.localeCompare(b.filePath, 'zh', { numeric: true }));
    await collect(group.files, group);
  }
  progress();
  return { movies, warnings: [...new Set(warnings)].slice(0, 20), stats };
}
