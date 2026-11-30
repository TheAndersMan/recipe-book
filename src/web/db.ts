/**
 * The phone's copy of everything, in IndexedDB. Recipes are kept as the same
 * markdown text the Mac keeps in files, keyed by sync id. That way a recipe
 * is byte-for-byte the same on both devices, and sync can compare them by hash.
 *
 * A home-screen web app on iOS keeps this until the app is deleted (Safari
 * tabs can lose it after a week unused; installed apps are exempt).
 */

const NAME = 'recipe-book'
const VERSION = 1
const RECIPES = 'recipes'
const META = 'meta'

let opening: Promise<IDBDatabase> | null = null

function open(): Promise<IDBDatabase> {
  opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(NAME, VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(RECIPES)) db.createObjectStore(RECIPES)
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META)
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => {
      opening = null
      reject(request.error ?? new Error('Couldn’t open the recipe database.'))
    }
  })
  return opening
}

/** Runs one request in its own transaction and resolves once that commits. */
async function run<T>(
  store: string,
  mode: IDBTransactionMode,
  action: (objects: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  const db = await open()
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(store, mode)
    const request = action(transaction.objectStore(store))
    transaction.oncomplete = () => resolve(request.result)
    transaction.onerror = () => reject(transaction.error ?? request.error)
    transaction.onabort = () => reject(transaction.error ?? new Error('Storage write was cancelled.'))
  })
}

export interface StoredRecipe {
  syncId: string
  raw: string
}

export async function allRecipes(): Promise<StoredRecipe[]> {
  const db = await open()
  return new Promise((resolve, reject) => {
    const out: StoredRecipe[] = []
    const transaction = db.transaction(RECIPES, 'readonly')
    const cursor = transaction.objectStore(RECIPES).openCursor()
    cursor.onsuccess = () => {
      const at = cursor.result
      if (!at) return
      out.push({ syncId: String(at.key), raw: String(at.value) })
      at.continue()
    }
    transaction.oncomplete = () => resolve(out)
    transaction.onerror = () => reject(transaction.error)
  })
}

export async function readRecipe(syncId: string): Promise<string | undefined> {
  return run<string | undefined>(RECIPES, 'readonly', (objects) => objects.get(syncId))
}

export async function writeRecipe(syncId: string, raw: string): Promise<void> {
  await run(RECIPES, 'readwrite', (objects) => objects.put(raw, syncId))
}

export async function deleteRecipe(syncId: string): Promise<void> {
  await run(RECIPES, 'readwrite', (objects) => objects.delete(syncId))
}

export async function readMeta<T>(key: string): Promise<T | undefined> {
  return run<T | undefined>(META, 'readonly', (objects) => objects.get(key))
}

/** Writing undefined removes the key. */
export async function writeMeta(key: string, value: unknown): Promise<void> {
  if (value === undefined) await run(META, 'readwrite', (objects) => objects.delete(key))
  else await run(META, 'readwrite', (objects) => objects.put(value, key))
}
