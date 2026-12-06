// GitHub 私有仓库同步：本地 IndexedDB 是工作副本，远端 state.json + images/<id>.jpg 才是两台手机共享的真源。
// 只依赖 db.js / merge.js —— store.js 反向 import 本模块的 touch()，不能成环。
import * as db from './db.js';
import { mergeBundles } from './merge.js';

const API = 'https://api.github.com';
const STATE_PATH = 'state.json';
const IMAGE_DIR = 'images';
const DEBOUNCE_MS = 4000;
const MAX_RETRY = 3;
const ENTITIES = ['knowledge', 'plans', 'kbs', 'tags'];

let config = null;
let configLoaded = false;
let timer = null;
let pushing = null;
let inited = false;

const isDirty = row => !row.syncedAt || row.syncedAt < (row.updatedAt || 0);
const isImagePending = row => !row.pushedAt;

function contentsPath(path) {
  return `/repos/${config.repo}/contents/${path}`;
}

function refQuery() {
  return `?ref=${encodeURIComponent(config.branch)}`;
}

// ---------- 配置 ----------

export async function getConfig() {
  if (!configLoaded) {
    config = await db.metaGet('syncConfig', null);
    configLoaded = true;
  }
  return config;
}

export function parseRepo(input) {
  const text = String(input || '').trim().replace(/\.git$/, '').replace(/\/+$/, '');
  const short = /^([\w.-]+)\/([\w.-]+)$/.exec(text);
  if (short) return { repo: `${short[1]}/${short[2]}`, error: '' };
  const url = /^https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)/i.exec(text);
  if (url) return { repo: `${url[1]}/${url[2]}`, error: '' };
  return { repo: '', error: '仓库要写成 owner/name，例如 keita514/review-data' };
}

export async function setConfig({ repo, branch, token }) {
  const parsed = parseRepo(repo);
  if (parsed.error) throw new Error(parsed.error);
  if (!token.trim()) throw new Error('还没填 token');
  config = {
    repo: parsed.repo,
    branch: (branch || '').trim() || 'main',
    token: token.trim(),
  };
  configLoaded = true;
  await db.metaSet('syncConfig', config);
  return config;
}

export async function clearConfig() {
  config = null;
  configLoaded = true;
  await db.metaSet('syncConfig', null);
}

// ---------- HTTP 小工具 ----------

async function apiRequest(path, { method = 'GET', query = '', body = null } = {}) {
  let res;
  try {
    res = await fetch(`${API}${path}${query}`, {
      method,
      cache: 'no-store',
      headers: {
        Authorization: `Bearer ${config.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error('连不上 GitHub：网络不通，或手机访问 api.github.com 被拦');
  }
  const text = await res.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = { message: text.slice(0, 120) };
    }
  }
  return { status: res.status, json };
}

function ghMessage(status, json) {
  const raw = json && json.message ? json.message : '';
  if (status === 401) return 'token 无效或已过期，请重新填写';
  if (status === 403) return `GitHub 拒绝访问（权限不足或限流）：${raw}`;
  if (status === 404) return '仓库或文件找不到，检查仓库名与 token 的 Contents 写权限';
  if (status === 451) return '仓库被 GitHub 屏蔽';
  return raw ? `GitHub 返回 ${status}：${raw}` : `GitHub 返回 ${status}`;
}

const EMPTY_BYTES = new Uint8Array(0);

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function base64ToBytes(text) {
  const binary = atob(String(text).replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodeBase64Json(text) {
  if (!text) return null;
  return JSON.parse(new TextDecoder().decode(base64ToBytes(text)));
}

async function blobToBase64(blob) {
  const bytes = blob && blob.size ? new Uint8Array(await blob.arrayBuffer()) : EMPTY_BYTES;
  return bytesToBase64(bytes);
}

// ---------- 本地 / 远端数据包 ----------

async function readLocalBundle() {
  const [rows, deletes] = await Promise.all([
    Promise.all(ENTITIES.map(name => db.getAll(name))),
    db.getAll('deletes'),
  ]);
  const bundle = { deletes: {} };
  ENTITIES.forEach((name, index) => { bundle[name] = rows[index]; });
  for (const row of deletes) bundle.deletes[row.key] = row;
  return bundle;
}

function entityOfKey(key) {
  if (key.startsWith('kb:')) return 'kb';
  if (key.startsWith('k:')) return 'knowledge';
  if (key.startsWith('p:')) return 'plan';
  if (key.startsWith('t:')) return 'tag';
  if (key.startsWith('i:')) return 'image';
  return 'knowledge';
}

function bundleFromRemote(state) {
  const bundle = { knowledge: [], plans: [], kbs: [], tags: [], deletes: {} };
  for (const name of ENTITIES) bundle[name] = Array.isArray(state[name]) ? state[name] : [];
  for (const [key, tomb] of Object.entries(state && state.deletes || {})) {
    const deletedAt = typeof tomb === 'number' ? tomb : (tomb && tomb.deletedAt) || 0;
    const entity = typeof tomb === 'object' && tomb && tomb.entity ? tomb.entity : entityOfKey(key);
    bundle.deletes[key] = { key, entity, deletedAt, syncedAt: 0 };
  }
  return bundle;
}

function withoutSyncedAt(rows) {
  return rows.map(row => {
    const copy = { ...row };
    delete copy.syncedAt;
    return copy;
  });
}

function stateForRemote(bundle, at) {
  const deletes = {};
  for (const [key, tomb] of Object.entries(bundle.deletes)) {
    deletes[key] = { entity: tomb.entity, deletedAt: tomb.deletedAt || 0 };
  }
  return {
    schemaVersion: 2,
    updatedAt: at,
    knowledge: withoutSyncedAt(bundle.knowledge),
    plans: withoutSyncedAt(bundle.plans),
    kbs: withoutSyncedAt(bundle.kbs),
    tags: withoutSyncedAt(bundle.tags),
    deletes,
  };
}

function localIndex(local) {
  const byId = {};
  for (const name of ENTITIES) byId[name] = new Map(local[name].map(row => [row.id, row]));
  return byId;
}

function businessVersion(row) {
  return JSON.stringify(row, (key, value) => {
    if (key === 'syncedAt') return undefined;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(Object.keys(value).sort().map(name => [name, value[name]]));
    }
    return value;
  });
}

async function applyToLocal(merged, at, local, remote = merged) {
  const before = localIndex(local);
  const seen = localIndex(remote);
  return db.update([...ENTITIES, 'deletes'], rows => {
    const current = { ...rows, deletes: Object.fromEntries(rows.deletes.map(row => [row.key, row])) };
    const live = localIndex(current);
    const incoming = { ...merged };
    for (const name of ENTITIES) {
      incoming[name] = merged[name].map(row => {
        const latest = live[name].get(row.id);
        // 同毫秒的新操作仍须胜过请求前快照，未改的记录则接受远端队列修复。
        if (latest && businessVersion(latest) !== businessVersion(before[name].get(row.id))
          && (latest.updatedAt || 0) >= (row.updatedAt || 0)) return latest;
        return row;
      });
    }
    const reconciled = mergeBundles(incoming, current);
    const puts = [];
    const deletes = [];
    for (const name of ENTITIES) {
      reconciled[name] = reconciled[name].map(row => ({
        ...row,
        syncedAt: businessVersion(row) === businessVersion(seen[name].get(row.id))
          ? Math.max(at, row.updatedAt || 0) : 0,
      }));
      puts.push([name, reconciled[name]]);
      const keep = new Set(reconciled[name].map(row => row.id));
      const gone = current[name].filter(row => !keep.has(row.id)).map(row => row.id);
      if (gone.length) deletes.push([name, gone]);
    }
    const tombs = Object.values(reconciled.deletes).map(tomb => ({
      ...tomb,
      syncedAt: businessVersion(tomb) === businessVersion(remote.deletes[tomb.key])
        ? Math.max(at, tomb.deletedAt || 0) : 0,
    }));
    reconciled.deletes = Object.fromEntries(tombs.map(tomb => [tomb.key, tomb]));
    puts.push(['deletes', tombs]);
    return { puts, deletes, result: reconciled };
  });
}

function diff(local, merged) {
  const added = merged.knowledge.filter(row => !local.knowledge.some(old => old.id === row.id)).length;
  const removed = local.knowledge.filter(row => !merged.knowledge.some(kept => kept.id === row.id)).length;
  const updated = merged.knowledge.filter(row => {
    const old = local.knowledge.find(item => item.id === row.id);
    return old && (old.updatedAt || 0) !== (row.updatedAt || 0);
  }).length;
  return { added, updated, removed };
}

// ---------- 远端读写 ----------

async function readRemoteState() {
  const { status, json } = await apiRequest(contentsPath(STATE_PATH), { query: refQuery() });
  if (status === 404) return { exists: false, sha: '', bundle: bundleFromRemote({}) };
  if (status !== 200) throw new Error(ghMessage(status, json));
  const state = decodeBase64Json(json.content) || {};
  return { exists: true, sha: json.sha, bundle: bundleFromRemote(state) };
}

async function writeRemoteState(sha, bundle, at, message) {
  const body = {
    message,
    content: bytesToBase64(new TextEncoder().encode(JSON.stringify(stateForRemote(bundle, at)))),
    branch: config.branch,
  };
  if (sha) body.sha = sha;
  const { status, json } = await apiRequest(contentsPath(STATE_PATH), { method: 'PUT', body });
  if (status === 409 || (status === 422 && json?.message?.includes('"sha" wasn\'t supplied'))) {
    return { conflict: true };
  }
  if (status !== 200 && status !== 201) throw new Error(ghMessage(status, json));
  return { ok: true, sha: json && json.content ? json.content.sha : '' };
}

async function uploadImages(rows, onProgress) {
  let done = 0;
  for (const image of rows) {
    const body = {
      message: `图片 ${image.id}`,
      content: await blobToBase64(image.blob),
      branch: config.branch,
    };
    const { status, json } = await apiRequest(contentsPath(`${IMAGE_DIR}/${image.id}.jpg`), { method: 'PUT', body });
    if (status !== 200 && status !== 201 && status !== 409) throw new Error(`图片上传失败：${ghMessage(status, json)}`);
    // 409 = 别台设备已经传过同名图片，内容不可变，直接当作已同步
    await db.put('images', { ...image, pushedAt: Date.now() });
    done += 1;
    if (onProgress) onProgress({ phase: 'images', done, total: rows.length });
  }
  return done;
}

async function pendingImages() {
  return (await db.getAll('images')).filter(isImagePending);
}

async function listRemoteImageIds() {
  const { status, json } = await apiRequest(contentsPath(IMAGE_DIR), { query: refQuery() });
  if (status === 404) return new Set();
  if (status !== 200) throw new Error(ghMessage(status, json));
  const entries = Array.isArray(json) ? json : [json];
  return new Set(entries.filter(e => e && e.name && e.name.endsWith('.jpg')).map(e => e.name.slice(0, -4)));
}

async function downloadImage(id) {
  const { status, json } = await apiRequest(contentsPath(`${IMAGE_DIR}/${id}.jpg`), { query: refQuery() });
  if (status !== 200) throw new Error(`图片 ${id} 下载失败：${ghMessage(status, json)}`);
  const blob = new Blob([base64ToBytes(json.content)], { type: 'image/jpeg' });
  await db.put('images', { id, blob, pushedAt: Date.now() });
}

async function recordError(message) {
  const state = (await db.metaGet('syncState', null)) || {};
  await db.metaSet('syncState', { ...state, lastError: message, lastErrorAt: Date.now() });
}

// ---------- 对外：实时推送 ----------

async function runPush(onProgress) {
  if (!config) return { skipped: '未配置远端' };
  const images = await pendingImages();
  const first = await readLocalBundle();
  const dirtyCount = ENTITIES.reduce((sum, name) => sum + first[name].filter(isDirty).length, 0)
    + Object.values(first.deletes).filter(isDirty).length;
  if (!images.length && !dirtyCount) return { pushed: 0, images: 0, clean: true };

  let uploaded = 0;
  if (images.length) uploaded = await uploadImages(images, onProgress);

  for (let attempt = 0; attempt < MAX_RETRY; attempt += 1) {
    // 冲突后重读本地：这几次往返里用户可能又点了"不会"
    const local = await readLocalBundle();
    const { exists, sha, bundle } = await readRemoteState();
    const merged = mergeBundles(local, bundle);
    const at = Date.now();
    const result = await writeRemoteState(exists ? sha : '', merged, at, `同步 ${new Date(at).toLocaleString('zh-CN')}`);
    if (result.conflict) continue;
    await applyToLocal(merged, at, local);
    const state = (await db.metaGet('syncState', null)) || {};
    await db.metaSet('syncState', { ...state, lastSyncAt: at, lastError: '' });
    return { pushed: dirtyCount, images: uploaded, ...diff(local, merged) };
  }
  throw new Error('远端刚被另一台设备改过好几次，稍等再点「立即推送」');
}

export async function pushPending(onProgress) {
  if (!config) await getConfig();
  try {
    const result = await runPush(onProgress);
    return result;
  } catch (error) {
    await recordError(error.message);
    throw error;
  }
}

export function flush() {
  if (!pushing) {
    pushing = pushPending().catch(() => {}).then(value => {
      pushing = null;
      return value;
    });
  }
  return pushing;
}

// store.js 每个写操作后调用：没配置就完全不碰网络
export function touch() {
  if (!config) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    flush();
  }, DEBOUNCE_MS);
}

// ---------- 对外：全量拉取（合并，两边都不丢） ----------

export async function pullAll(onProgress) {
  if (!config) await getConfig();
  if (!config) throw new Error('还没有配置远端仓库');
  try {
    const result = await runPull(onProgress);
    await recordError('');
    return result;
  } catch (error) {
    await recordError(error.message);
    throw error;
  }
}

async function runPull(onProgress) {
  const local = await readLocalBundle();
  const { exists, sha, bundle: remote } = await readRemoteState();
  if (!exists) {
    const pushed = await pushPending(onProgress);
    return { ...pushed, firstUpload: true };
  }
  const merged = mergeBundles(local, remote);
  const at = Date.now();
  const applied = await applyToLocal(merged, at, local, remote);
  const summary = diff(local, applied);

  const referenced = new Set();
  for (const knowledge of applied.knowledge) (knowledge.imageIds || []).forEach(id => referenced.add(id));
  const tombstoned = new Set(Object.keys(applied.deletes).filter(key => key.startsWith('i:')).map(key => key.slice(2)));
  const have = new Set((await db.getAll('images')).map(row => row.id));
  const remoteIds = await listRemoteImageIds();
  const missing = [...remoteIds].filter(id => referenced.has(id) && !have.has(id) && !tombstoned.has(id));

  for (let i = 0; i < missing.length; i += 1) {
    await downloadImage(missing[i]);
    if (onProgress) onProgress({ phase: 'images', done: i + 1, total: missing.length });
  }

  // 本机独有或本机更新的记录仍是脏的，顺手推回去，另一台设备才能看到
  const pushed = await pushPending(onProgress);
  const state = (await db.metaGet('syncState', null)) || {};
  await db.metaSet('syncState', { ...state, lastSyncAt: Date.now(), lastError: '' });
  return { ...summary, images: missing.length, pushed: pushed.pushed || 0 };
}

// ---------- 对外：状态与连通性 ----------

export async function status() {
  if (!config) await getConfig();
  const [rows, deletes, images, state] = await Promise.all([
    Promise.all(ENTITIES.map(name => db.getAll(name))),
    db.getAll('deletes'),
    db.getAll('images'),
    db.metaGet('syncState', null),
  ]);
  const pending = rows.reduce((sum, list) => sum + list.filter(isDirty).length, 0)
    + deletes.filter(isDirty).length;
  return {
    configured: Boolean(config),
    repo: config ? config.repo : '',
    branch: config ? config.branch : '',
    pending,
    pendingImages: images.filter(isImagePending).length,
    knowledge: rows[0].length,
    images: images.length,
    lastSyncAt: (state && state.lastSyncAt) || 0,
    lastError: (state && state.lastError) || '',
  };
}

export async function testConnection() {
  if (!config) await getConfig();
  if (!config) throw new Error('还没有配置远端仓库');
  try {
    const { status: repoStatus, json: repo } = await apiRequest(`/repos/${config.repo}`);
    if (repoStatus !== 200) throw new Error(ghMessage(repoStatus, repo));
    if (!(repo.permissions && (repo.permissions.push || repo.permissions.admin))) {
      throw new Error('这个 token 对仓库只有读权限，写不进去');
    }
    const branch = await apiRequest(`/repos/${config.repo}/branches/${encodeURIComponent(config.branch)}`);
    if (repo.default_branch !== config.branch && branch.status !== 200) {
      throw new Error(`分支 ${config.branch} 不存在`);
    }
    const { exists } = await readRemoteState();
    return { writable: true, hasState: exists };
  } catch (error) {
    await recordError(error.message);
    throw error;
  }
}

// 启动后跑一次：网络恢复/页面重新可见时也跑，runPush 内部会先判断有没有脏数据
export async function init() {
  await getConfig();
  if (inited) return;
  inited = true;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && timer) {
      clearTimeout(timer);
      timer = null;
      flush();
    }
  });
  window.addEventListener('online', () => flush());
  if (config) flush();
}
