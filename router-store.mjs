export const routerStorageKey = 'se-workflow.router.v1';
const databaseName = 'se-workflow.router';
const objectStoreName = 'workspace';
const recordKey = 'snapshot';
const statuses = new Set(['ready', 'waiting', 'running', 'completed', 'failed', 'suspended', 'paused']);

function emptyCache() {
  return {projects: []};
}

function normalizeCache(cache) {
  const valid = Array.isArray(cache?.projects) && cache.projects.every(run =>
    typeof run?.id === 'string' && typeof run.source === 'string' &&
    (run.version === undefined || (Number.isSafeInteger(run.version) && run.version >= 0)) &&
    typeof run.state?.spec?.project === 'string' && Array.isArray(run.state.modules) &&
    run.state.modules.every(module => statuses.has(module?.status)) &&
    Array.isArray(run.state.changes) && Array.isArray(run.state.events));
  if (!valid || new Set(cache.projects.map(run => run.id)).size !== cache.projects.length) {
    throw new Error('本地协调记录格式无效。');
  }
  return {...cache, projects: cache.projects.map(run => ({version: 0, ...run}))};
}

export async function openRouterDatabase(indexedDb) {
  const database = await new Promise((resolve, reject) => {
    const request = indexedDb.open(databaseName, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(objectStoreName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  database.onversionchange = () => database.close();

  return (operation, mode = 'readwrite') => new Promise((resolve, reject) => {
    const transaction = database.transaction(objectStoreName, mode);
    const records = transaction.objectStore(objectStoreName);
    const request = records.get(recordKey);
    let result;
    let failure;
    transaction.oncomplete = () => resolve(result);
    transaction.onabort = () => reject(failure ?? transaction.error ?? new Error('协调记录保存失败。'));
    request.onsuccess = () => {
      try {
        // Read, compare, and write while the same readwrite transaction is active.
        const {value, next} = operation(request.result);
        result = value;
        if (next !== undefined) records.put(next, recordKey);
      } catch (error) {
        failure = error;
        transaction.abort();
      }
    };
  });
}

export function createRouterStore(legacyStorage, connect) {
  let legacy = emptyCache();
  let warning = '';
  try {
    const raw = legacyStorage.getItem(routerStorageKey);
    if (raw !== null) legacy = normalizeCache(JSON.parse(raw));
  } catch {
    warning = '无法读取此前保存在浏览器中的协调记录。';
  }

  let memory = {projects: legacy.projects};
  let database;
  const ready = (async () => {
    try {
      const transact = await connect();
      const initial = await transact(saved => saved === undefined ? {value: memory, next: memory} :
        {value: normalizeCache(saved)});
      database = transact;
      return initial;
    } catch {
      warning = '浏览器无法安全保存协调进度。本页操作仅保留在内存中。';
      return memory;
    }
  })();

  async function transact(operation) {
    await ready;
    if (database) return database(operation);
    const {value, next} = operation(memory);
    memory = next ?? memory;
    return value;
  }

  return {
    ready,
    legacyPreference: {active: legacy.active, open: legacy.open},
    get warning() { return warning; },
    async read() {
      await ready;
      return database ? database(cache => ({value: cache}), 'readonly') : memory;
    },
    open(state, {fresh = false} = {}) {
      const source = JSON.stringify(state.mode ? {spec:state.spec, mode:state.mode} : state.spec);
      return transact(current => {
        const existing = current.projects.findLast(run => run.source === source);
        if (existing && !fresh) return {value: {cache: current, id: existing.id, existing: true}};

        const ids = new Set(current.projects.map(run => run.id));
        let number = ids.size + 1;
        while (ids.has(String(number))) number++;
        const run = {id: String(number), source, state, version: 0};
        const sameName = current.projects.some(item => item.state.spec.project === state.spec.project);
        const next = {...current, projects: [...current.projects, run]};
        return {value: {cache: next, id: run.id, sameName}, next};
      });
    },
    update(expected, change) {
      return transact(current => {
        const saved = current.projects.find(run => run.id === expected.id);
        if (!saved || saved.source !== expected.source || saved.version !== expected.version ||
            saved.state.runId !== expected.state.runId) {
          return {value: {cache: current, conflict: true}};
        }

        const updated = {...saved, version: saved.version + 1, state: change(saved.state)};
        const projects = current.projects.map(run => run.id === updated.id ? updated : run);
        const next = {...current, projects};
        return {value: {cache: next, conflict: false}, next};
      });
    },
  };
}
