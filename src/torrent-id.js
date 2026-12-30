const hex40 = /^[a-f0-9]{40}$/i;
const base32 = /^[a-z2-7]{32}$/i;
const videoExt = /\.(mp4|m4v|mkv|avi|mov|webm|ts|m2ts|mpg|mpeg|wmv)$/i;

export function infoHashOf(value) {
  const text = String(value ?? '').trim();
  return hex40.test(text) || base32.test(text) ? text.toLowerCase() : null;
}

function trackerURL(value) {
  const text = String(value ?? '').trim().replace(/^tracker:/i, '');
  return /^(?:udp|http|https|ws|wss):\/\//i.test(text) ? text : null;
}

export function magnetURI({ infoHash, sources = [], name } = {}) {
  const hash = infoHashOf(infoHash);
  if (!hash) return null;
  const params = new URLSearchParams();
  params.set('xt', `urn:btih:${hash}`);
  if (name) params.set('dn', String(name).slice(0, 200));
  for (const source of sources) {
    const tracker = trackerURL(source);
    if (tracker) params.append('tr', tracker);
  }
  return `magnet:?${params}`;
}

export function parseTorrentRef(value, extra = {}) {
  if (value && typeof value === 'object') {
    if (value.torrent) return parseTorrentRef(value.torrent, extra);
    const infoHash = infoHashOf(value.infoHash);
    const magnet = typeof value.magnet === 'string' ? parseTorrentRef(value.magnet, extra) : null;
    const torrentUrl = typeof value.torrentUrl === 'string' ? value.torrentUrl : extra.torrentUrl;
    if (!infoHash && !magnet && !torrentUrl) return null;
    return {
      infoHash: infoHash || magnet?.infoHash,
      magnet: magnet?.magnet || (infoHash ? magnetURI({ infoHash, sources: value.sources || extra.sources, name: value.name || extra.name }) : undefined),
      torrentUrl,
      fileIdx: Number.isInteger(value.fileIdx) ? value.fileIdx : extra.fileIdx,
      sources: [...new Set([...(magnet?.sources || []), ...(Array.isArray(value.sources) ? value.sources : extra.sources || [])]
        .map(trackerURL).filter(Boolean))],
      name: value.name || extra.name || magnet?.name,
    };
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = value.trim();
  const hash = infoHashOf(text);
  if (hash) return parseTorrentRef({ infoHash: hash }, extra);
  if (!/^magnet:\?/i.test(text) || text.length > 8192) return null;
  let url;
  try { url = new URL(text); } catch { return null; }
  const xt = url.searchParams.getAll('xt').map(item => /^urn:btih:([^&]+)$/i.exec(item)?.[1]).find(Boolean);
  const infoHash = infoHashOf(xt);
  if (!infoHash) return null;
  return {
    infoHash,
    magnet: text,
    fileIdx: extra.fileIdx,
    sources: url.searchParams.getAll('tr').map(trackerURL).filter(Boolean),
    name: url.searchParams.get('dn') || extra.name,
  };
}

export function torrentFromCandidate(candidate) {
  if (!candidate || typeof candidate !== 'object') return parseTorrentRef(candidate);
  return parseTorrentRef(candidate.torrent) || parseTorrentRef(candidate.url) || parseTorrentRef(candidate);
}

export function torrentFromStream(row) {
  if (!row || typeof row !== 'object') return null;
  if (row.infoHash) return parseTorrentRef({
    infoHash: row.infoHash,
    fileIdx: Number.isInteger(row.fileIdx) ? row.fileIdx : undefined,
    sources: Array.isArray(row.sources) ? row.sources : [],
    name: row.behaviorHints?.filename || row.title || row.name,
  });
  return parseTorrentRef(row.url);
}

export function pickTorrentFile(files, fileIdx) {
  if (!Array.isArray(files) || !files.length) return null;
  if (Number.isInteger(fileIdx) && files[fileIdx]) return files[fileIdx];
  const videos = files.filter(file => videoExt.test(file.name || file.path || ''));
  return (videos.length ? videos : files).reduce((best, file) => (file.length > best.length ? file : best));
}

export const torrentKey = ref => ref?.infoHash || ref?.torrentUrl || ref?.magnet;
