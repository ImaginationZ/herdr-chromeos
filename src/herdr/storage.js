// A mod's own `localStorage`. herdr-shell gives each mod a store of its own
// (crates/herdr-shell/src/storage.rs); a page has one per origin, which every
// same-origin iframe shares too. So the build hands each mod module this
// store under the name `localStorage` (tests/kit/build.ts), leaving the mod's
// source as it is. Keys live in the page's storage as "mod:<name>:<key>".

export function modStorage(name) {
  const prefix = `mod:${name}:`;
  const keys = () => Object.keys(globalThis.localStorage).filter((k) => k.startsWith(prefix));
  return {
    getItem: (k) => globalThis.localStorage.getItem(prefix + k),
    setItem: (k, v) => globalThis.localStorage.setItem(prefix + k, String(v)),
    removeItem: (k) => globalThis.localStorage.removeItem(prefix + k),
    clear: () => keys().forEach((k) => globalThis.localStorage.removeItem(k)),
    key: (i) => keys()[i]?.slice(prefix.length) ?? null,
    get length() { return keys().length; },
  };
}
