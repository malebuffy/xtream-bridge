import { createStatePolling } from './state-polling.js';

const $ = id => document.getElementById(id);
const el = (tag, content, className) => {
  const node = document.createElement(tag);
  if (content !== undefined) node.textContent = content;
  if (className) node.className = className;
  return node;
};
const sourceEditor = $('source-editor'), sourceForm = $('source-form');
const accountForm = $('account-form'), cloudForm = $('cloud-form');
const playbackForm = $('playback-settings-form');
const confirmationDialog = $('source-confirmation'), confirmationForm = $('source-confirmation-form');
const cloudProviders = { stremio: 'Stremio', nuvio: 'Nuvio' };
let state, csrf, currentSource, currentAccount, cloudRequest, importedName, pendingConfirmation;
let importDrafts = [];
let playlistRead = Promise.resolve();
const named = (form, name) => form.elements.namedItem(name);
const sourceChoice = () => named(sourceForm, 'type').value.split(':');

function notice(message = '', error = false) {
  const out = $('notice');
  out.hidden = !message;
  out.textContent = message;
  out.classList.toggle('error', error);
}

async function api(path, method = 'GET', body, signal, confirmation) {
  let response;
  try {
    response = await fetch(`/admin/api/${path}`, { method, headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(csrf ? { 'X-Bridge-CSRF': csrf } : {}),
      ...(confirmation ? { 'X-Bridge-Confirmation': confirmation } : {}),
    }, body: body === undefined ? undefined : JSON.stringify(body), signal });
  } catch (error) {
    if (error.name === 'AbortError' && signal?.reason?.name !== 'TimeoutError') throw error;
    throw Object.assign(new Error('Could not reach Xtream Bridge.'), { retryable: true });
  }
  if (response.status === 401 && path !== 'login') signedOut();
  const payload = await response.json().catch(error => {
    if (error.name === 'AbortError' && signal?.reason?.name !== 'TimeoutError') throw error;
    if (!response.ok) return null;
    throw Object.assign(new Error('Xtream Bridge returned an incomplete response.'), { retryable: true });
  });
  if (!response.ok) throw Object.assign(new Error(payload?.error || `Request failed (${response.status})`), {
    status: response.status, retryable: response.status === 429 || response.status >= 500,
  });
  return payload;
}

function signedOut() {
  polling.stop();
  csrf = state = null;
  $('dashboard').hidden = $('logout').hidden = true;
  $('sign-in').hidden = false;
  finishSourceConfirmation();
  closeSource();
  accountForm.hidden = true;
  named($('login'), 'password').value = '';
  clearConnection();
}

const checkingLinks = report => ['queued', 'running', 'cancelling'].includes(report?.status);

function showState(next) {
  const mode = named(playbackForm, 'playbackMode');
  if (!state || mode.value === state.playbackMode) mode.value = next.playbackMode;
  state = next;
  csrf = state.csrf;
  $('dashboard').hidden = $('logout').hidden = false;
  $('sign-in').hidden = true;
  renderLists();
}

const polling = createStatePolling({
  load: () => api('state', 'GET', undefined, AbortSignal.timeout(8000)),
  apply: showState,
  isActive: snapshot => snapshot.sources.some(item => item.status !== 'idle' || checkingLinks(item.playbackCheck)),
  connection: online => { $('dashboard-connection').hidden = online; },
  onError: error => notice(error.message, true),
});
const reload = polling.refresh;

async function requestBackgroundWork(path, method) {
  try { await api(path, method, undefined, AbortSignal.timeout(8000)); }
  catch (error) {
    if (!error.retryable) throw error;
    // The request may have arrived. Reconcile from status without sending it twice.
    void reload({ followRequest: true }).catch(err => notice(err.message, true));
    throw new Error('Could not confirm the request. Check the source status before trying again.');
  }
  await reload({ followRequest: true });
}

async function perform(action, button) {
  if (button) button.disabled = true;
  try { await action(); } catch (error) { notice(error.message, true); }
  finally { if (button) button.disabled = false; }
}
function button(name, action, style = 'quiet') {
  const btn = el('button', name, style);
  btn.type = 'button';
  btn.addEventListener('click', () => perform(action, btn));
  return btn;
}
function listItem(title, meta, buttons) {
  const row = el('div', undefined, 'item'), description = el('div'), actions = el('div', undefined, 'actions');
  description.append(el('strong', title, 'item-title'), el('p', meta, 'meta'));
  actions.append(...buttons);
  row.append(description, actions);
  return row;
}

function renderLists() {
  $('sources').replaceChildren(...(state.sources.length ? state.sources.map(source => {
    const type = state.adapters.find(a => a.id === source.type)?.label || source.type;
    const status = source.status !== 'idle' ? source.status
      : source.error ? `Sync failed: ${source.error}` : source.synced ? `Synced ${new Date(source.synced * 1000).toLocaleString()}` : 'Not synced';
    const report = source.playbackCheck;
    const active = checkingLinks(report);
    const check = button(active ? 'Cancel link check' : 'Check all links', async () => {
      await requestBackgroundWork(`sources/${source.id}/check-links`, active ? 'DELETE' : 'POST');
    });
    check.disabled = !source.synced || report?.status === 'cancelling';
    const row = listItem(source.name, `${type} · ${source.count} catalog titles · ${status}`, [
      button('Edit', async () => openSource(await api(`sources/${source.id}`))),
      button('Sync', () => requestBackgroundWork(`sources/${source.id}/refresh`, 'POST')),
      check,
      button('Delete', async () => {
        if (!confirm(`Delete "${source.name}" and remove it from all accounts?`)) return;
        await api(`sources/${source.id}`, 'DELETE');
        if (currentSource?.id === source.id) closeSource();
        notice('Source deleted.');
        await reload();
      }, 'quiet danger'),
    ]);
    if (report) {
      const { mode, status, checked, discovered, episodesDiscovered, reachable, noMatch, unverified,
        seriesChecked, seriesTotal, seriesUnavailable, stopReason } = report;
      const label = mode === 'direct' ? 'Direct play' : 'Proxy';
      const phase = { queued: 'Queued', running: 'Checking', cancelling: 'Cancelling',
        complete: 'Complete', cancelled: 'Cancelled', failed: 'Failed', blocked: 'Stopped by upstream' }[status];
      row.firstElementChild.append(el('p', `Link check (${label}) · ${phase} · ${checked}/${discovered} media entries checked `
        + (episodesDiscovered ? `(including ${episodesDiscovered} episodes discovered) ` : '')
        + `· ${reachable} reachable, ${noMatch} no match, ${unverified} inconclusive`
        + (seriesTotal ? ` · ${seriesChecked}/${seriesTotal} series looked up` : '')
        + (seriesUnavailable ? ` (${seriesUnavailable} unavailable)` : ''), 'meta'));
      if (stopReason) {
        row.firstElementChild.append(el('p', stopReason === 'rateLimited'
          ? 'The upstream add-on repeatedly rate-limited link lookups (HTTP 429). The player catalog was not changed.'
          : 'The upstream add-on repeatedly denied link lookups (HTTP 401/403). The player catalog was not changed.', 'meta'));
      }
    }
    if (source.verifiedMode) {
      const current = source.verifiedMode === state.playbackMode;
      row.firstElementChild.append(el('p', current ? 'Only verified entries are shown to players.'
        : 'No entries shown in this playback mode. Run Check all links to verify them.', 'meta'));
    }
    return row;
  }) : [el('p', 'No sources yet.', 'muted')]));
  $('accounts').replaceChildren(...(state.accounts.length ? state.accounts.map(account => {
    const expiry = account.expires && new Date(account.expires * 1000);
    const status = !account.enabled ? 'Disabled' : expiry && expiry <= new Date() ? 'Expired' : 'Active';
    return listItem(account.username, `${status} · ${account.sources.length} sources${expiry ? ` · expires ${expiry.toLocaleString()}` : ''}`, [
      button('Connect', () => showConnection(account.username)),
      button('Edit', () => openAccount(account)),
      button('Delete', async () => {
        if (!confirm(`Delete account "${account.username}"?`)) return;
        await api(`accounts/${account.id}`, 'DELETE');
        if (currentAccount?.id === account.id) accountForm.hidden = true;
        clearConnection();
        notice('Account deleted.');
        await reload();
      }, 'quiet danger'),
    ]);
  }) : [el('p', 'No accounts yet.', 'muted')]));
}

function initTypeOptions(source) {
  const list = named(sourceForm, 'type');
  list.replaceChildren(...state.adapters.flatMap(adapter =>
    adapter.id === 'addon' && !source?.id
      ? Object.entries(cloudProviders).map(([id, label]) => new Option(`${label} add-on`, `addon:${id}`))
      : [new Option(adapter.label, adapter.id)]));
  list.value = source?.type || 'm3u';
  list.disabled = Boolean(source?.id);
}

async function readPlaylistFile(file, input) {
  if (!file?.files[0] || !input || input.disabled) return;
  if (file.files[0].size > 32 * 1024 * 1024) throw new Error('Choose an M3U file smaller than 32 MB, or use a playlist URL.');
  input.value = await file.files[0].text();
}

function renderFields(values = {}, storedSecrets = []) {
  playlistRead = Promise.resolve();
  const [type] = sourceChoice();
  const adapter = state.adapters.find(a => a.id === type);
  const rows = adapter.fields.map(schema => {
    const { key, label, type, secret, min, max, required, writeOnly, values: choices } = schema;
    const saved = storedSecrets.includes(key);
    const wrapper = el('label', label, type === 'checkbox' ? 'check' : '');
    let input;
    if (type === 'select') {
      input = el('select');
      input.replaceChildren(...Object.entries(choices).map(([v, display]) => new Option(display, v)));
    } else if (['textarea', 'playlist'].includes(type)) {
      input = el('textarea');
      if (writeOnly) input.spellcheck = false;
    } else {
      input = el('input');
      input.type = secret ? 'password' : type || 'text';
      if (min !== undefined) input.min = min;
      if (max !== undefined) input.max = max;
      input.autocomplete = 'off';
    }
    input.name = `config-${key}`;
    input.required = Boolean(required && !saved);
    if (type === 'checkbox') {
      input.checked = values[key] === true;
      wrapper.prepend(input);
    } else {
      if (values[key] !== undefined || schema.default !== undefined) input.value = values[key] ?? schema.default;
      wrapper.append(input);
    }
    const controls = [wrapper];
    let file;
    if (type === 'playlist') {
      file = el('input');
      const fileLabel = el('label', 'Upload an M3U file (or paste its contents below)');
      file.type = 'file';
      file.accept = '.m3u,.m3u8,text/plain,audio/x-mpegurl,application/vnd.apple.mpegurl';
      file.addEventListener('change', () => {
        const save = $('save-source');
        save.disabled = true;
        playlistRead = readPlaylistFile(file, input).finally(() => { save.disabled = false; });
        void perform(() => playlistRead);
      });
      fileLabel.append(file);
      controls.unshift(fileLabel);
    }
    if (saved) {
      input.placeholder = 'Saved — leave blank to keep';
      if (!required) {
        const remove = el('input'), removeLabel = el('label', `Remove saved ${label}`, 'check muted');
        remove.type = 'checkbox';
        remove.name = `clear-${key}`;
        remove.addEventListener('change', () => {
          input.disabled = remove.checked;
          if (file) file.disabled = remove.checked;
        });
        removeLabel.prepend(remove);
        controls.push(removeLabel);
      }
    }
    return controls;
  }).flat();
  if (adapter.id === 'm3u') rows.push(el('p',
    'Live channels and Movies put every playlist row in that catalog. Series groups titles such as Show S01E02 into shows with episodes. Detect automatically uses those episode titles, then treats .mp4 and .mkv files as movies and other entries as live channels.',
    'muted'));
  if (adapter.id === 'cloudstream') rows.push(el('p',
    'Enter the URL of a running CloudStream server, or the manifest.json URL of a Stremio-compatible CloudStream bridge. A repository of .cs3 plugin files cannot be run here; install those plugins in the CloudStream server first.',
    'muted'));
  if (adapter.id === 'torrent') rows.push(el('p',
    'Torrent playback works only in Proxy mode. The bridge downloads the selected file and transcodes it to MPEG-TS with ffmpeg. Direct play cannot send magnet links to Xtream players.',
    'muted'));
  $('source-fields').replaceChildren(...rows);
}

function openSource(source) {
  currentSource = source;
  importedName = undefined;
  sourceForm.reset();
  initTypeOptions(source);
  named(sourceForm, 'name').value = source?.name || '';
  $('source-title').textContent = source?.id ? 'Edit source' : 'Add source';
  renderFields(source?.config, source?.storedSecrets);
  showImportDrafts([]);
  updateCloud();
  sourceEditor.hidden = false;
  named(sourceForm, source?.id ? 'name' : 'type').focus();
}

function clearCloudResults() {
  $('cloud-results').replaceChildren();
  $('cloud-results').hidden = true;
}

function resetCloud() {
  cloudRequest?.abort();
  cloudRequest = undefined;
  cloudForm.reset();
  clearCloudResults();
  $('cloud').open = false;
}

function showImportDrafts(addons) {
  const many = addons.length > 1;
  const name = named(sourceForm, 'name');
  $('source-name-label').hidden = name.disabled = many;
  for (const field of ['config-companions', 'config-playbackFromCompanions']) {
    const control = named(sourceForm, field);
    if (control) control.closest('label').hidden = addons.length > 0;
  }
  $('imported-sources').hidden = !many;
  $('save-source').textContent = many ? `Save ${addons.length} sources and sync` : 'Save and sync';
  const labels = [];
  importDrafts = addons.map(addon => {
    if (!many) return { url: addon.url, name };
    const label = el('label', addon.name), input = el('input');
    input.required = true;
    input.maxLength = name.maxLength;
    input.value = addon.name.trim().slice(0, input.maxLength);
    label.append(input);
    labels.push(label);
    return { url: addon.url, name: input };
  });
  $('imported-source-names').replaceChildren(...labels);
}

function updateCloud() {
  resetCloud();
  const [, provider] = sourceChoice();
  $('cloud').hidden = !provider;
  $('profile-label').hidden = named(cloudForm, 'profile').disabled = provider !== 'nuvio';
  if (provider) $('cloud-title').textContent = `Import add-ons from your ${cloudProviders[provider]} account`;
}

function closeSource() {
  currentSource = undefined;
  importedName = undefined;
  sourceEditor.hidden = true;
  sourceForm.reset();
  $('source-fields').replaceChildren();
  showImportDrafts([]);
  resetCloud();
}

function finishSourceConfirmation(proof) {
  const pending = pendingConfirmation;
  pendingConfirmation = undefined;
  if (confirmationDialog.open) confirmationDialog.close();
  confirmationForm.reset();
  pending?.resolve(proof);
}

function askSourceConfirmation(sourceId) {
  $('source-confirmation-error').hidden = true;
  return new Promise(resolve => {
    pendingConfirmation = { sourceId, resolve };
    confirmationDialog.showModal();
  });
}

async function updateSource(id, payload) {
  const path = `sources/${id}`;
  try { await api(path, 'PUT', payload); }
  catch (error) {
    if (error.status !== 428) throw error;
    const proof = await askSourceConfirmation(id);
    if (!proof) return false;
    await api(path, 'PUT', payload, undefined, proof);
  }
  return true;
}

function openAccount(account) {
  currentAccount = account;
  accountForm.reset();
  $('account-title').textContent = account ? 'Edit Xtream account' : 'Create an Xtream account';
  named(accountForm, 'username').value = account?.username || '';
  const pass = named(accountForm, 'password');
  pass.type = 'password';
  pass.required = !account;
  pass.placeholder = account ? 'Leave blank to keep current password' : '';
  named(accountForm, 'enabled').checked = account?.enabled !== 0;
  if (account?.expires != null) {
    const expiry = new Date(account.expires * 1000);
    named(accountForm, 'expires').value = new Date(expiry.getTime() - expiry.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  }
  $('grants').replaceChildren(...(state.sources.length ? state.sources.map(source => {
    const label = el('label', source.name, 'check'), input = el('input');
    input.type = 'checkbox';
    input.name = 'grant';
    input.value = source.id;
    input.checked = Boolean(account?.sources.includes(source.id));
    label.prepend(input);
    return label;
  }) : [el('p', 'Add a source first, or assign one later.', 'muted')]));
  accountForm.hidden = false;
  named(accountForm, 'username').focus();
}

function clearConnection() {
  for (const id of ['connection-server', 'connection-user', 'connection-password', 'connection-playlist']) $(id).value = '';
  $('connection').hidden = true;
}
function showConnection(username, password) {
  if (!password && $('connection-user').value === username) password = $('connection-password').value;
  $('connection-server').value = state.baseURL;
  $('connection-user').value = username;
  $('connection-password').value = password || '';
  $('connection-password-row').hidden = $('connection-playlist-row').hidden = !password;
  $('connection-playlist').value = password ? `${state.baseURL}/get.php?${new URLSearchParams({
    username, password, type: 'm3u_plus', output: 'm3u8',
  })}` : '';
  $('connection').hidden = false;
  $('connection-server').focus();
}

$('login').addEventListener('submit', event => {
  event.preventDefault();
  void perform(async () => {
    try { await api('login', 'POST', Object.fromEntries(new FormData(event.target))); }
    finally { named(event.target, 'password').value = ''; }
    notice();
    await reload();
  }, event.submitter);
});
$('logout').addEventListener('click', () => perform(async () => { await api('logout', 'POST'); signedOut(); notice(); }, $('logout')));
playbackForm.addEventListener('submit', event => {
  event.preventDefault();
  const mode = named(playbackForm, 'playbackMode');
  void perform(async () => {
    const { playbackMode } = await api('settings', 'PUT', { playbackMode: mode.value });
    state.playbackMode = playbackMode;
    renderLists();
    notice('Playback settings saved.');
  }, event.submitter);
});
$('new-source').addEventListener('click', () => openSource());
$('new-account').addEventListener('click', () => openAccount());
$('cancel-source').addEventListener('click', closeSource);
$('cancel-source-confirmation').addEventListener('click', () => finishSourceConfirmation());
confirmationDialog.addEventListener('cancel', event => { event.preventDefault(); finishSourceConfirmation(); });
confirmationForm.addEventListener('submit', async event => {
  event.preventDefault();
  const pending = pendingConfirmation;
  if (!pending) return;
  const button = event.submitter, passwordInput = named(confirmationForm, 'password');
  const password = passwordInput.value;
  passwordInput.value = '';
  $('source-confirmation-error').hidden = true;
  if (button) button.disabled = true;
  try {
    const { confirmation } = await api('confirm-source-change', 'POST', { sourceId: pending.sourceId, password });
    if (pendingConfirmation === pending) finishSourceConfirmation(confirmation);
  } catch (error) {
    if (pendingConfirmation === pending) {
      $('source-confirmation-error').textContent = error.message;
      $('source-confirmation-error').hidden = false;
      passwordInput.focus();
    }
  } finally { if (button) button.disabled = false; }
});
$('cancel-account').addEventListener('click', () => { accountForm.hidden = true; accountForm.reset(); });
$('hide-connection').addEventListener('click', clearConnection);
named(sourceForm, 'type').addEventListener('change', () => {
  const name = named(sourceForm, 'name');
  if (name.value === importedName) name.value = '';
  importedName = undefined;
  renderFields();
  showImportDrafts([]);
  updateCloud();
});
$('generate').addEventListener('click', () => {
  const input = named(accountForm, 'password');
  input.value = [...crypto.getRandomValues(new Uint8Array(16))].map(val => val.toString(16).padStart(2, '0')).join('');
  input.type = 'text';
  input.focus();
});
sourceForm.addEventListener('submit', event => {
  event.preventDefault();
  void perform(async () => {
    const [type] = sourceChoice();
    const adapter = state.adapters.find(item => item.id === type);
    const id = currentSource?.id;
    await playlistRead;
    const playlistFile = sourceForm.querySelector('#source-fields input[type=file]');
    await readPlaylistFile(playlistFile, named(sourceForm, 'config-playlist'));
    const config = Object.fromEntries(adapter.fields.flatMap(({ key, type, writeOnly }) => {
      const input = named(sourceForm, `config-${key}`);
      if (id && writeOnly) {
        if (named(sourceForm, `clear-${key}`)?.checked) return [[key, null]];
        if (!input.value.trim()) return [];
      }
      return [[key, type === 'checkbox' ? input.checked : input.value]];
    }));
    let message = 'Source saved. Catalog sync started.';
    if (importDrafts.length) {
      const multiple = importDrafts.length > 1;
      const sources = importDrafts.map(draft => ({
        name: draft.name.value,
        config: multiple ? { ...config, companions: draft.url } : config,
      }));
      const imported = await api('sources/import', 'POST', { sources });
      const created = imported.filter(row => row.created).length;
      const skipped = imported.length - created;
      message = `${created} ${created === 1 ? 'source' : 'sources'} created.${skipped ? ` ${skipped} already existed.` : ' Catalog sync started.'}`;
    } else {
      const payload = { name: named(sourceForm, 'name').value, type, config };
      if (id) {
        if (!await updateSource(id, payload)) return;
      } else await api('sources', 'POST', payload);
    }
    closeSource();
    notice(message);
    await reload();
  }, event.submitter);
});
accountForm.addEventListener('submit', event => {
  event.preventDefault();
  void perform(async () => {
    const data = new FormData(accountForm);
    const { username, password, expires } = Object.fromEntries(data);
    const id = currentAccount?.id;
    await api(id ? `accounts/${id}` : 'accounts', id ? 'PUT' : 'POST', {
      username, password, expires: expires ? Math.floor(new Date(expires).getTime() / 1000) : null,
      enabled: data.has('enabled'), sources: data.getAll('grant').map(Number),
    });
    accountForm.hidden = true;
    accountForm.reset();
    notice('Account saved.');
    await reload();
    showConnection(username, password);
  }, event.submitter);
});

cloudForm.addEventListener('submit', event => {
  event.preventDefault();
  const [, platform] = sourceChoice();
  if (!platform || sourceEditor.hidden) return;
  void perform(async () => {
    cloudRequest?.abort();
    const request = cloudRequest = new AbortController();
    clearCloudResults();
    let addons;
    const data = { ...Object.fromEntries(new FormData(cloudForm)), platform };
    named(cloudForm, 'password').value = named(cloudForm, 'token').value = '';
    try { addons = await api('cloud-addons', 'POST', data, request.signal); }
    catch (error) { if (request.signal.aborted) return; throw error; }
    finally { if (cloudRequest === request) cloudRequest = undefined; }
    if (request.signal.aborted) return;
    const results = $('cloud-results');
    results.hidden = false;
    if (!addons.length) { results.replaceChildren(el('p', 'No compatible manifest URLs were returned.', 'muted')); return; }
    const primary = el('select');
    primary.replaceChildren(...addons.map((row, i) => new Option(row.name, i)));
    const primaryLabel = el('label', 'Catalog add-on');
    primaryLabel.append(primary);
    const others = el('fieldset');
    others.append(el('legend', 'Add-ons to import (one source each)'));
    for (const [i, row] of addons.entries()) {
      const label = el('label', row.name, 'check'), input = el('input');
      input.type = 'checkbox';
      input.value = i;
      label.prepend(input);
      others.append(label);
    }
    const updateChoices = () => {
      for (const input of others.querySelectorAll('input')) {
        input.disabled = input.value === primary.value;
        if (input.disabled) input.checked = false;
      }
    };
    primary.addEventListener('change', updateChoices);
    updateChoices();
    results.replaceChildren(primaryLabel, others, button('Use selected add-ons', () => {
      const main = addons[Number(primary.value)];
      const companions = [...others.querySelectorAll('input:checked')].map(input => addons[Number(input.value)])
        .filter(addon => addon.url !== main.url);
      const name = named(sourceForm, 'name');
      if (companions.length < 2 && (!name.value.trim() || name.value === importedName)) {
        importedName = (companions[0] || main).name.trim().slice(0, name.maxLength).trimEnd();
        name.value = importedName;
      }
      named(sourceForm, 'config-url').value = main.url;
      named(sourceForm, 'config-companions').value = companions.length === 1 ? companions[0].url : '';
      showImportDrafts(companions.length ? companions : [main]);
      resetCloud();
      importDrafts[0].name.focus();
    }));
  }, event.submitter);
});

reload().catch(() => { if (!state) signedOut(); });
