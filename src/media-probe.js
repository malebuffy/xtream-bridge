import { upstream, webURL } from './upstream.js';
import { torrentFromCandidate } from './torrent-id.js';
import { probeTorrent } from './torrents.js';

export const mimeType = headers => headers['content-type']?.split(';')[0].trim().toLowerCase();
export const isDocument = mime => mime === 'text/html' || mime?.includes('xml') || mime?.includes('json');
export const mediaOptions = (adapter, cfg, url, purpose = 'media') =>
  adapter?.requestOptions?.(cfg, url, purpose) || { allowPrivate: cfg.allowPrivate };
export const needsHeaders = (options, headers) =>
  Object.keys(options.headers || {}).length > 0 || Object.keys(headers || {}).length > 0;

export async function probeMedia(url, options, headers, signal) {
  const result = await upstream(url, { ...options, headers: { ...options.headers, ...headers, Range: 'bytes=0-63' }, signal });
  result.body.destroy();
  const usable = [200, 206].includes(result.status) && !isDocument(mimeType(result.headers)) &&
    result.headers['content-length'] !== '0';
  return { usable, status: result.status };
}

export async function checkPlaybackItem(adapter, config, item, mode, signal) {
  let attempts = 0, uncertain = false, lookupBlock, sawCandidate = false;
  async function* candidates() {
    if (item.torrent || item.url) yield { url: item.url, torrent: item.torrent };
    else if (adapter.playbackCandidates)
      yield* adapter.playbackCandidates(config, item, signal, error => {
        uncertain = true;
        if (error?.upstreamStatus === 429) lookupBlock = 'rateLimited';
        else if ([401, 403].includes(error?.upstreamStatus)) lookupBlock ??= 'accessDenied';
      });
    else if (adapter.resolve) yield await adapter.resolve(config, item, signal);
  }
  for await (const candidate of candidates()) {
    sawCandidate = true;
    if (signal.aborted) return { status: 'unverified' };
    const torrent = torrentFromCandidate(candidate);
    if (torrent) {
      if (mode === 'direct') continue;
      try {
        if (await probeTorrent(torrent, AbortSignal.any([signal, AbortSignal.timeout(20_000)]), { allowPrivate: config.allowPrivate }))
          return { status: 'reachable' };
      } catch { uncertain = true; }
      if (++attempts >= 5) break;
      continue;
    }
    const url = webURL(candidate.url);
    const opts = mediaOptions(adapter, config, url.href);
    if (mode === 'direct' && needsHeaders(opts, candidate.headers)) continue;
    try {
      const { usable, status } = await probeMedia(url, opts, candidate.headers, signal);
      if (usable) return { status: 'reachable' };
      if (![200, 206, 401, 403, 404, 410].includes(status)) uncertain = true;
    } catch { uncertain = true; }
    if (++attempts >= 5) break;
  }
  return { status: uncertain || signal.aborted ? 'unverified' : 'noMatch',
    block: sawCandidate ? undefined : lookupBlock };
}
