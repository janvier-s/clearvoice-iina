"use strict";

const PROFILES_FILE = "@data/profiles.json";
const MAX_PROFILES = 150;

function isRemoteUrl(mediaPath) {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(mediaPath || "");
}

function parentFolder(mediaPath) {
  if (!mediaPath || isRemoteUrl(mediaPath)) return "";
  const idx = mediaPath.lastIndexOf("/");
  return idx > 0 ? mediaPath.slice(0, idx) : "/";
}

function getProfileKey(mediaPath, scope = "folder") {
  if (!mediaPath) return null;
  if (isRemoteUrl(mediaPath)) {
    try {
      const match = mediaPath.match(/^([a-z][a-z0-9+.-]*:\/\/[^/?#]+)/i);
      return match ? `url:${match[1].toLowerCase()}` : `url:${mediaPath}`;
    } catch {
      return `url:${mediaPath}`;
    }
  }
  if (scope === "file") {
    return `file:${mediaPath}`;
  }
  return `folder:${parentFolder(mediaPath)}`;
}

function createProfileStore(fileApi) {
  let cache = null;

  // Every IINA window runs its own plugin instance with its own cache. Re-read before each
  // write so one window doesn't overwrite profiles another window saved in the meantime.
  function loadAll({ fresh = false } = {}) {
    if (fresh) cache = null;
    if (cache) return cache;
    try {
      if (fileApi?.exists?.(PROFILES_FILE)) {
        const raw = fileApi.read(PROFILES_FILE);
        const parsed = JSON.parse(raw || "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          cache = parsed;
          return cache;
        }
      }
    } catch {
      // Corrupt or unreadable store; start fresh.
    }
    cache = {};
    return cache;
  }

  function persist() {
    if (!cache || !fileApi?.write) return;
    const keys = Object.keys(cache);
    if (keys.length > MAX_PROFILES) {
      keys
        .sort((a, b) => (cache[b]?.updatedAt || 0) - (cache[a]?.updatedAt || 0))
        .slice(MAX_PROFILES)
        .forEach((oldKey) => {
          delete cache[oldKey];
        });
    }
    try {
      fileApi.write(PROFILES_FILE, JSON.stringify(cache));
    } catch {
      // Ignore write failures (e.g. read-only sandbox).
    }
  }

  return {
    get(mediaPath, scope = "folder") {
      const all = loadAll();
      // Exact file match takes precedence over folder match.
      const fileKey = getProfileKey(mediaPath, "file");
      if (fileKey && all[fileKey]) {
        return { key: fileKey, scope: "file", entry: all[fileKey] };
      }
      if (scope === "folder") {
        const folderKey = getProfileKey(mediaPath, "folder");
        if (folderKey && all[folderKey]) {
          return { key: folderKey, scope: "folder", entry: all[folderKey] };
        }
      }
      return null;
    },

    save(mediaPath, scope, payload) {
      const key = getProfileKey(mediaPath, scope);
      if (!key) return null;
      const all = loadAll({ fresh: true });
      all[key] = {
        ...payload,
        scope,
        updatedAt: Date.now(),
      };
      persist();
      return key;
    },

    remove(mediaPath) {
      const all = loadAll({ fresh: true });
      let removed = false;
      for (const s of ["file", "folder"]) {
        const key = getProfileKey(mediaPath, s);
        if (key && all[key]) {
          delete all[key];
          removed = true;
        }
      }
      if (removed) persist();
      return removed;
    },
  };
}

module.exports = {
  getProfileKey,
  createProfileStore,
};
