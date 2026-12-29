# Xtream Bridge

Xtream Bridge turns your media sources into one Xtream Codes login per viewer. The browser dashboard manages upstream sources, local usernames and passwords, expiry dates, and which sources each account can see. It serves live channels, movies and series through the Xtream Player API, and live channels and movies through an M3U URL. It also builds an XMLTV guide for sources with guide data.

## Run on a PC

Install **Node.js 24 LTS or later**. From the project folder in PowerShell:

```powershell
Copy-Item .env.example .env
notepad .env
npm ci
npm start
```

In `.env`, set `ADMIN_PASSWORD` to at least 12 characters. The administrator username is `admin` unless you change `ADMIN_USER`. Open [http://127.0.0.1:8080/admin/](http://127.0.0.1:8080/admin/) and sign in.

On Linux or macOS, use `cp .env.example .env` and your regular editor. To connect from another device on a trusted LAN, set `HOST=0.0.0.0`, allow the port on the private network, and use your PC's LAN IP (or set `PUBLIC_URL=http://192.168.1.10:8080`, using your own address). For public access, use HTTPS as below.

1. **Add source** and enter its settings. Wait for the initial sync; the dashboard shows status and item count. **Sync** refreshes a source manually. Automatic refresh defaults to 30 minutes and can be disabled with `REFRESH_MINUTES=0`.
2. **Add account**, generate a password, and check the sources that account should see. An account with no assigned sources signs in but has an empty catalog.
3. In your player, select **Xtream Codes** and use the server URL, username and password from the **Player connection** panel. Alternatively paste the M3U URL for live channels and movies. Use the Xtream login to browse series and episodes.

The admin password comes from `.env` or the service environment. It is separate from all player passwords. You can rename, disable, expire, or delete player accounts in the dashboard. Use an account edit to set a new password if you lose the old one.

Under **Playback settings**, **Direct play** is the default. It redirects the player to the upstream media URL so video traffic goes straight to the player. The player must support redirects and be able to reach the upstream server. Redirects reveal the upstream URL, including any credentials or tokens it contains; previously issued upstream URLs are not revocable by the bridge. Direct mode never falls back to proxying video. Streams that need custom request headers are skipped or fail if no compatible stream is available. Choose **Proxy through the bridge** to relay video and rewrite HLS playlists. The setting is server-wide and applies to new playback requests without restarting.

After syncing a source, click **Check all links** on its Sources card. The background scan checks cataloged channels, movies, and every episode it discovers in the selected playback mode. Each episode counts as a separate media entry, so the scan total can exceed the number of catalog titles. Once it completes, players see only entries that passed; a series is shown only if at least one of its episodes passed. Failed and inconclusive entries stay in the source so a later check can restore them. A cancelled or failed scan leaves the previous catalog in place, as does a scan stopped after repeated upstream access denials or rate limits. Normal syncs don't publish new or changed links until they're checked, and switching playback mode requires a new check for previously filtered sources. Checks use short HTTP requests from the bridge; they don't guarantee playback on a specific device. Scans in progress do not resume after a server restart.

When editing a source, stored upstream credentials, URLs, and uploaded playlists are never returned to the dashboard. Leave a saved field blank to keep it, or use **Remove saved** on an optional field. Replacing or removing a saved value, changing an upstream URL, or enabling LAN access on an existing source requires the administrator password again. If the upstream scheme, hostname, or port changes on an Xtream, Jellyfin, or Plex source, enter the upstream credentials again. The bridge still stores and uses those credentials server-side for playback; write-only fields do not encrypt the database.

## Connect sources

- **M3U:** Upload a file, paste its contents, or enter a URL. Choose live channels, movies, series, or automatic detection. Series mode groups titles such as `Show S01E02` into shows and episodes; automatic detection does the same when a title contains a season and episode number, then uses file extensions for the remaining rows. A single HLS or MPEG-TS channel can also be added by URL. An M3U with `tvg-id` can use its `x-tvg-url`/`url-tvg` header or an explicit XMLTV guide URL. Relative entries in uploaded text need a playlist base URL.
- **Xtream:** Enter the upstream server base URL and its username/password. Select the live format your provider supports, and choose live-only or live, movies and series. EPG is imported where the upstream provider supplies it. If the provider marks a channel with catch-up (`tv_archive`), players can browse that archive and request `/timeshift/...` or `/streaming/timeshift.php`. Direct play redirects to the provider archive; Proxy relays it. After upgrading, sync existing Xtream sources so archive flags are imported. Other Xtream panels may vary in endpoint and format compatibility.
- **Jellyfin:** Enter the server base URL and a Jellyfin API key or user access token. Set the optional Jellyfin user ID if you want to query that user's libraries. The adapter indexes movies and series and proxies the original playable files.
- **Plex:** Enter the address of the actual **Plex Media Server** (e.g. `http://192.168.1.10:32400`), not `app.plex.tv`, and an [X-Plex-Token](https://support.plex.tv/articles/204059436-finding-an-authentication-token-x-plex-token/) that can access its libraries. The adapter indexes movie and show libraries and direct-plays the first available media part.
- **Stremio and Nuvio:** Choose **Add source → Stremio add-on** or **Nuvio add-on**. Paste an installed add-on's configured manifest URL, or open **Import add-ons from your account**. The import reads the add-on list once using an email/password or an existing Stremio auth key or Nuvio access token; the cloud sign-in details aren't saved. For Nuvio, select the profile number (1–6). Choose a catalog add-on and check the add-ons you want to import. Each checked add-on gets a separate source that uses the shared catalog, and repeating the same import skips sources that already exist. If nothing is checked, the catalog add-on is imported on its own. For a stream-only add-on, you can enter title IDs manually (`movie:tt0000001`, `series:tt0000002`, `tv:channel-id`, etc., using IDs the add-on recognizes). A title can appear in the catalog even if no configured add-on returns a playable stream for it.
- **CloudStream:** Choose **Add source → CloudStream**. Enter the base URL of a CloudStream server that already has the plugins installed, plus its password if the server requires one. Leave providers blank to import every provider, or name the ones to use. The bridge reads each provider's home pages and resolves episodes and streams when a player opens a title. If a CloudStream bridge exposes a Stremio add-on, paste that `manifest.json` URL instead. A `repo.json` or `plugins.json` file only lists plugins; it does not run them.

Enable **Allow this source to access local network addresses** for on-LAN services you trust. A VM still needs network reachability to those servers, for example via a private VPN. `localhost` in Docker refers to the app container, and `localhost` on a VM refers to that VM. Use the source PC's reachable address when appropriate.

The bridge supports HTTP(S) media, including HLS, with range support for seeking when the upstream supports it. It does not transcode, convert HLS to MPEG-TS, relay DASH/DRM or torrent/magnet links, run Nuvio JavaScript plugins or CloudStream `.cs3` plugin files itself, record its own TV archive, or provide Plex cloud channels or Jellyfin/Plex Live TV tuners. Catch-up works only for upstream Xtream channels that already have an archive. Stremio/Nuvio watchlists and progress are not imported. Playback still depends on the client supporting the source container and codecs and on upstream account limits. Use content you have permission to share.

## Run on a VM with NGINX

1. Point a DNS name such as `iptv.example.com` at the VM. Install Node.js 24+, NGINX and a certificate for that name.
2. Copy the project to the VM and run `npm ci`. Create `.env` from `.env.example`, set `ADMIN_PASSWORD`, keep `HOST=127.0.0.1` and `PORT=8080`, and set `PUBLIC_URL=https://iptv.example.com` and `TRUST_PROXY=true`. Run `npm start` under your service manager from the project directory so the app restarts after reboots. Give its service user write access to the data directory.
3. Install `deploy/nginx.vm.conf` as an NGINX site. Replace the example hostname and certificate paths, then run `sudo nginx -t` and `sudo systemctl reload nginx`. Allow ports 80 and 443 on the VM firewall; don't open the Node port. Open `https://iptv.example.com/admin/`.

The NGINX config disables access logs because Xtream puts player passwords in query strings and playback paths. Keep those URLs out of logs on outer proxies as well. The SQLite database includes upstream URLs/tokens and uploaded playlists; treat it and its backups as secrets. Player passwords are stored as salted hashes. For a consistent offline backup, stop the app before copying its data directory.

### Docker Compose

Create `.env` and set `ADMIN_PASSWORD`, then run:

```sh
docker compose up -d --build
```

Compose runs the app behind NGINX at [http://127.0.0.1:8080/admin/](http://127.0.0.1:8080/admin/), with a persistent `bridge-data` volume. No Node installation is needed on the host. For a public VM, keep the Compose port bound to loopback and use `deploy/nginx.vm.conf` with host NGINX terminating HTTPS. Set `PUBLIC_URL` to that HTTPS origin in `.env` before starting Compose. The app port inside Compose isn't published. Change `NGINX_PORT` if port 8080 is occupied, and update the host reverse proxy target if using it.

## Add a source module

Add a trusted JavaScript module in `src/adapters/`. It is discovered at startup and its field definitions create the dashboard form. The existing M3U and Jellyfin adapters are small examples. Rebuild the image when adding one in Docker.

- Export a default object with `id`, `label`, `fields`, and `async sync(config, source)`. Field types include text, `url`, `select`, `checkbox`, `number`, `textarea`, and `playlist`. `validate(config)` is optional; use it for rules that involve more than one field.
- `sync` returns entries with `kind` (`live`, `movie`, `series`, or `episode`), a **stable** upstream `key`, `name`, and `category`. Playable entries can set `url` and `ext`; artwork uses `icon`. Episodes have `parent` (the series key), `season`, and `episode`.
- Optional hooks: `episodes(config, series)` loads episodes on demand, `resolve(config, item)` returns `{ url, headers }` for URLs that need to be resolved at playback, `timeshift(config, item, { start, duration, ext })` returns a catch-up `{ url }` for archive channels, `requestOptions(config, url, purpose)` supplies origin-scoped upstream headers, `guide(config, item)` supplies an XMLTV URL, and `epg(config, item, full, limit)` supplies Xtream-style listings. Use `src/upstream.js` for outbound HTTP.
- The bridge assigns persistent numeric Xtream IDs, handles authentication and source grants, and relays playback. Adapters do not implement player endpoints.

Run `npm test` for local tests covering account grants and revocation, catalogs, persistence, M3U/EPG, byte ranges, nested HLS, and every bundled adapter against test fixtures.
