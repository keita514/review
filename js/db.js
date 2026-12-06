// IndexedDB 访问层：应用里只有这里直接接触数据库
// 二期改用新库名 review-db-v2：plans 主键从 owner 变 id，IndexedDB 不支持改 keyPath，
// 原地 delete+重建需要在 upgrade 事务里回调链读旧数据，中途失败即丢本机数据；
// 故旧库整体只读，由 migrate.js 校验通过后再删。
const DB_NAME = 'review-db-v2';
export const LEGACY_DB_NAME = 'review-db';
const DB_VERSION = 1;

const STORES = [
  { name: 'knowledge', keyPath: 'id', indexes: ['owner', 'kbId', 'tagId'] },
  { name: 'plans', keyPath: 'id', indexes: ['owner'] },
  { name: 'kbs', keyPath: 'id', indexes: ['owner'] },
  { name: 'tags', keyPath: 'id', indexes: ['kbId'] },
  { name: 'images', keyPath: 'id' },
  { name: 'deletes', keyPath: 'key' },
  { name: 'meta', keyPath: 'key' },
];

let openPromise = null;

export function openDb() {
  if (!openPromise) {
    openPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        for (const def of STORES) {
          if (db.objectStoreNames.contains(def.name)) continue;
          const store = db.createObjectStore(def.name, { keyPath: def.keyPath });
          for (const index of def.indexes || []) store.createIndex(index, index);
        }
      };
      request.onblocked = () => reject(new Error('另一个标签页正占着数据库，请全部关闭后重新打开'));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('数据库打不开'));
    }).catch(error => {
      // 失败不缓存，否则一次偶发失败会让整站永久报错
      openPromise = null;
      throw error;
    });
  }
  return openPromise;
}

// 旧库可能不存在：open() 会顺手建空库，所以用 onupgradeneeded 识别"其实没有旧数据"并清掉
export function openLegacy() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(LEGACY_DB_NAME, 1);
    let createdEmpty = false;
    request.onupgradeneeded = () => { createdEmpty = true; };
    request.onblocked = () => reject(new Error('另一个标签页正占着旧数据库，请全部关闭后重新打开'));
    request.onerror = () => reject(request.error || new Error('旧数据打不开'));
    request.onsuccess = () => {
      if (createdEmpty) {
        request.result.close();
        indexedDB.deleteDatabase(LEGACY_DB_NAME);
        resolve(null);
      } else {
        resolve(request.result);
      }
    };
  });
}

export function dropLegacy() {
  return new Promise(resolve => {
    const request = indexedDB.deleteDatabase(LEGACY_DB_NAME);
    request.onsuccess = () => resolve(true);
    request.onerror = () => resolve(false);
    request.onblocked = () => resolve(false);
  });
}

function toPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function settle(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function getAll(storeName) {
  const db = await openDb();
  return toPromise(db.transaction(storeName, 'readonly').objectStore(storeName).getAll());
}

export async function getByIndex(storeName, index, value) {
  const db = await openDb();
  return toPromise(db.transaction(storeName, 'readonly').objectStore(storeName).index(index).getAll(value));
}

export async function get(storeName, key) {
  const db = await openDb();
  return toPromise(db.transaction(storeName, 'readonly').objectStore(storeName).get(key));
}

export async function put(storeName, value) {
  const db = await openDb();
  const tx = db.transaction(storeName, 'readwrite');
  tx.objectStore(storeName).put(value);
  await settle(tx);
  return value;
}

export async function putMany(storeName, values) {
  if (!values.length) return 0;
  const db = await openDb();
  const tx = db.transaction(storeName, 'readwrite');
  const store = tx.objectStore(storeName);
  for (const value of values) store.put(value);
  await settle(tx);
  return values.length;
}

export async function del(storeName, key) {
  const db = await openDb();
  const tx = db.transaction(storeName, 'readwrite');
  tx.objectStore(storeName).delete(key);
  await settle(tx);
}

export async function clear(storeName) {
  const db = await openDb();
  const tx = db.transaction(storeName, 'readwrite');
  tx.objectStore(storeName).clear();
  await settle(tx);
}

// 一条事务里写多个仓：知识与若干计划必须一起改完，否则中途崩溃会留下半截队列
export async function write(puts = [], deletes = []) {
  const names = [...new Set([...puts.map(entry => entry[0]), ...deletes.map(entry => entry[0])])];
  if (!names.length) return;
  const db = await openDb();
  const tx = db.transaction(names, 'readwrite');
  for (const [storeName, values] of puts) {
    const store = tx.objectStore(storeName);
    for (const value of values) store.put(value);
  }
  for (const [storeName, keys] of deletes) {
    const store = tx.objectStore(storeName);
    for (const key of keys) store.delete(key);
  }
  await settle(tx);
}

export async function update(names, transform) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(names, 'readwrite');
    const rows = {};
    let remaining = names.length;
    let result;
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
    for (const name of names) {
      const request = tx.objectStore(name).getAll();
      request.onsuccess = () => {
        rows[name] = request.result;
        if (--remaining) return;
        try {
          const change = transform(rows);
          for (const [storeName, values] of change.puts || []) {
            const store = tx.objectStore(storeName);
            for (const value of values) store.put(value);
          }
          for (const [storeName, keys] of change.deletes || []) {
            const store = tx.objectStore(storeName);
            for (const key of keys) store.delete(key);
          }
          result = change.result;
        } catch (error) {
          reject(error);
          tx.abort();
        }
      };
    }
  });
}

export async function metaGet(key, fallback = null) {
  const row = await get('meta', key);
  return row ? row.value : fallback;
}

export async function metaSet(key, value) {
  await put('meta', { key, value });
}
