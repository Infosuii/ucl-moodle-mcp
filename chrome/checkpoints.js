// Only interrupted scans need to survive a Chromium restart. IndexedDB supports
// Maps and Sets directly. Keep session keys and assessment descriptions out.
const LIMIT = 8;

async function transaction(operate) {
  if (!globalThis.indexedDB) return;
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open("ucl-moodle-resume", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("scans");
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction("scans", "readwrite");
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
      operate(tx.objectStore("scans"));
    });
  } finally {
    db.close();
  }
}

export async function restore(id, session, restart) {
  let saved;
  await transaction((store) => {
    const cursor = store.openCursor();
    cursor.onsuccess = () => {
      const row = cursor.result;
      if (!row) return;
      if (row.value.expires <= Date.now() || row.value.session !== session || (restart && row.key === id)) {
        row.delete();
      } else if (row.key === id) {
        saved = row.value;
      }
      row.continue();
    };
  });
  return saved;
}

export async function checkpoint(id, scan) {
  await transaction((store) => {
    if (!scan) {
      store.delete(id);
      return;
    }
    const { session, expires, pages, found, index } = scan;
    store.put({ session, expires, pages, found, index }, id);
    const rows = store.openCursor();
    const ages = [];
    rows.onsuccess = () => {
      const row = rows.result;
      if (row) {
        ages.push([row.key, row.value.expires]);
        row.continue();
      } else {
        ages.sort((a, b) => b[1] - a[1]);
        for (const [key] of ages.slice(LIMIT)) store.delete(key);
      }
    };
  });
}
