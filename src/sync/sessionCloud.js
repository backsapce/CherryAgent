import { sessionCreatedAt } from '../sessionRefresh.js';

export function normalizeSessionArchive(value) {
  const days = typeof value?.days === 'string' && /^\d+$/.test(value.days) ? Number(value.days) : value?.days;
  return {
    enabled: value?.enabled === true,
    days: Number.isSafeInteger(days) && days >= 0 ? days : 15,
  };
}

// The index stays local even in cloud-only mode. Only actual session bodies
// and their sealed chunks may be omitted from the OPFS scan.
export function cloudSessionId(path) {
  return /^(?:sessions|messages)\/([^/]+)\.json$/.exec(path)?.[1]
    || /^sessions\/([^/]+)\/c\d{4,}\.json\.gz$/.exec(path)?.[1];
}

export function sessionArchivePolicy(syncConfig, sessions, now = Date.now()) {
  const { enabled, days } = normalizeSessionArchive(syncConfig?.sessionArchive);
  if (!syncConfig?.enabled || !enabled) return () => false;
  const cutoff = now - days * 86400000;
  const eligible = new Set();
  for (const session of sessions) {
    if (session?.id == null) continue;
    const created = sessionCreatedAt(session);
    if (days === 0 || (created != null && created < cutoff)) eligible.add(String(session.id));
  }
  return (path) => eligible.has(cloudSessionId(path));
}

// Project missing files into the file manager only. Physical files always
// win (e.g. an offline edit), and the sync scanner never sees synthetic rows.
export function addCloudFiles(children, dir, files) {
  const prefix = dir ? `${dir}/` : '';
  const index = new Map(children.map((item) => [item.name, item]));
  const subdirs = new Map();
  for (const [path, entry] of files) {
    if (!path.startsWith(prefix)) continue;
    const parts = path.slice(prefix.length).split('/');
    let parent = dir;
    let nodes = children;
    let names = index;
    for (const name of parts.slice(0, -1)) {
      let node = names.get(name);
      if (!node) {
        node = { id: `dir-${parent || 'root'}-${name}`, name, parentDir: parent, type: 'directory', children: [] };
        nodes.push(node);
        names.set(name, node);
      }
      node.cloudOnly = true;
      parent = parent ? `${parent}/${name}` : name;
      nodes = node.children;
      if (!nodes) break;
      if (!subdirs.has(parent)) subdirs.set(parent, new Map(nodes.map((child) => [child.name, child])));
      names = subdirs.get(parent);
    }
    const name = parts.at(-1);
    if (!nodes || names.has(name)) continue;
    nodes.push({
      id: `file-${parent || 'root'}-${name}`, type: 'file', name, fileName: name,
      parentDir: parent, category: parent, cloudOnly: true, size: entry.size,
      lastModified: Date.parse(entry.updatedAt) || 0,
    });
  }
}

// A cache move changes the file tree without changing React's session bodies.
const fileListeners = new Set();

export function subscribeCloudFiles(listener) {
  fileListeners.add(listener);
  return () => fileListeners.delete(listener);
}

export function notifyCloudFilesChanged() {
  for (const listener of fileListeners) listener();
}
