/**
 * Manual, three-way sync between a device's own copy of the recipes and the
 * shared copy in Firestore. Shared by the Mac (markdown files) and the phone
 * (browser storage) — each supplies its own LocalSide; everything that decides
 * what happens lives here. Keep this free of Node/Electron imports.
 *
 * The unit of sync is a recipe's whole markdown text, keyed by the `sync_id`
 * in its frontmatter. For each recipe we compare three versions: this device's,
 * the remote one, and the one both sides had at the last sync (the "base").
 * Comparing against the base is what tells "changed here" from "changed there"
 * without trusting either device's clock.
 */

export interface LocalEntry {
  syncId: string
  content: string
}

export interface RemoteEntry {
  syncId: string
  /** Null for a tombstone — the recipe was deleted on some device. */
  content: string | null
  /** Which device last wrote it, for naming a conflict copy. */
  device?: string
  /** Firestore's version stamp, used as a precondition on writes. */
  updateTime: string
}

/** Content hash per sync id, as of the last sync. */
export type SyncBase = Record<string, string>

export interface LocalSide {
  list(): Promise<LocalEntry[]>
  write(syncId: string, content: string): Promise<void>
  remove(syncId: string): Promise<void>
}

export interface RemoteSide {
  list(): Promise<RemoteEntry[]>
  /**
   * Writes a recipe, or a tombstone when content is null. `expected` is the
   * updateTime the plan was made against, or null if the document must not
   * exist yet. Throws RemoteChangedError if that no longer holds.
   */
  put(syncId: string, content: string | null, expected: string | null): Promise<void>
}

export interface SyncCodec {
  title(content: string): string
  /** The same recipe under a new sync id, retitled to sit beside the original. */
  copyAs(content: string, syncId: string, title: string): string
}

export class RemoteChangedError extends Error {
  constructor() {
    super('Another device synced at the same time. Sync again to pick up its changes.')
  }
}

export type Action =
  | { kind: 'same'; syncId: string; hash: string | null }
  | { kind: 'pull'; syncId: string; content: string }
  | { kind: 'push'; syncId: string; content: string; expected: string | null }
  | { kind: 'deleteLocal'; syncId: string }
  | { kind: 'deleteRemote'; syncId: string; expected: string }
  | {
      kind: 'conflict'
      syncId: string
      local: string
      remote: string
      device?: string
      expected: string
    }

export interface SyncSummary {
  sent: number
  received: number
  deletedHere: number
  deletedThere: number
  /** Titles of copies made because both sides edited the same recipe. */
  copies: string[]
}

/** Deletions big enough that we stop and ask before doing them. */
export interface DeletionCheck {
  here: number
  there: number
}

export class NeedsConfirmationError extends Error {
  constructor(readonly deletions: DeletionCheck) {
    super('This sync would delete several recipes.')
  }
}

export async function hashContent(content: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(content))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** 20 lowercase alphanumerics — safe as a Firestore document id and in YAML unquoted. */
export function newSyncId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(20))
  return [...bytes].map((byte) => alphabet[byte % alphabet.length]).join('')
}

interface Hashed {
  local: Map<string, { content: string; hash: string }>
  remote: Map<string, { entry: RemoteEntry; hash: string | null }>
}

async function hashBoth(local: LocalEntry[], remote: RemoteEntry[]): Promise<Hashed> {
  const hashed: Hashed = { local: new Map(), remote: new Map() }
  for (const entry of local) {
    hashed.local.set(entry.syncId, { content: entry.content, hash: await hashContent(entry.content) })
  }
  for (const entry of remote) {
    hashed.remote.set(entry.syncId, {
      entry,
      hash: entry.content === null ? null : await hashContent(entry.content)
    })
  }
  return hashed
}

/**
 * Decides, per recipe, what a sync does. Pure — no I/O — so the rules can be
 * tested on their own.
 *
 * With L, R, B the local, remote and base hashes (null meaning absent or
 * deleted): equal sides are already in sync; if only one side moved away from
 * the base, that side wins; if both did, it's a conflict. An edit always beats
 * a delete, and two edits keep both versions — sync never silently drops work.
 */
export function plan(hashed: Hashed, base: SyncBase): Action[] {
  const ids = new Set([...hashed.local.keys(), ...hashed.remote.keys(), ...Object.keys(base)])
  const actions: Action[] = []

  for (const syncId of ids) {
    const local = hashed.local.get(syncId)
    const remote = hashed.remote.get(syncId)
    const L = local?.hash ?? null
    const R = remote?.hash ?? null
    const B = base[syncId] ?? null
    const expected = remote?.entry.updateTime ?? null

    if (L === R) {
      actions.push({ kind: 'same', syncId, hash: L })
    } else if (L === B) {
      // Only the remote side changed.
      actions.push(
        R === null
          ? { kind: 'deleteLocal', syncId }
          : { kind: 'pull', syncId, content: remote!.entry.content! }
      )
    } else if (R === B) {
      // Only this side changed.
      actions.push(
        L === null
          ? { kind: 'deleteRemote', syncId, expected: expected! }
          : { kind: 'push', syncId, content: local!.content, expected }
      )
    } else if (L === null) {
      // Deleted here, edited there: keep the edit.
      actions.push({ kind: 'pull', syncId, content: remote!.entry.content! })
    } else if (R === null) {
      // Deleted there, edited here: keep the edit.
      actions.push({ kind: 'push', syncId, content: local!.content, expected })
    } else {
      actions.push({
        kind: 'conflict',
        syncId,
        local: local!.content,
        remote: remote!.entry.content!,
        device: remote!.entry.device,
        expected: expected!
      })
    }
  }

  return actions
}

/**
 * Deleting a handful of recipes is a normal sync. Deleting most of them almost
 * always means something went wrong — the recipe folder was changed or emptied
 * — and pushing that out would empty the other device too.
 */
function deletionCheck(actions: Action[], base: SyncBase): DeletionCheck | null {
  const here = actions.filter((action) => action.kind === 'deleteLocal').length
  const there = actions.filter((action) => action.kind === 'deleteRemote').length
  const known = Object.keys(base).length
  const risky = (count: number): boolean => count > 3 && count > known * 0.25
  return risky(here) || risky(there) ? { here, there } : null
}

export interface SyncOptions {
  local: LocalSide
  remote: RemoteSide
  codec: SyncCodec
  base: SyncBase
  /**
   * Called with the base as it stands when the run ends — even after a
   * failure, with `finished` false.
   */
  saveBase: (base: SyncBase, finished: boolean) => Promise<void>
  /** Set after the user has confirmed a large deletion. */
  allowDeletions?: boolean
}

export async function runSync(options: SyncOptions): Promise<SyncSummary> {
  const { local, remote, codec } = options
  const hashed = await hashBoth(await local.list(), await remote.list())
  const actions = plan(hashed, options.base)

  if (!options.allowDeletions) {
    const check = deletionCheck(actions, options.base)
    if (check) throw new NeedsConfirmationError(check)
  }

  // Updated action by action, so a run that fails halfway still records what
  // it finished. Rerunning converges either way: anything already copied shows
  // up as identical on both sides.
  const base: SyncBase = { ...options.base }
  const summary: SyncSummary = { sent: 0, received: 0, deletedHere: 0, deletedThere: 0, copies: [] }
  let finished = false

  try {
    for (const action of actions) {
      switch (action.kind) {
        case 'same':
          if (action.hash === null) delete base[action.syncId]
          else base[action.syncId] = action.hash
          break

        case 'pull':
          await local.write(action.syncId, action.content)
          base[action.syncId] = await hashContent(action.content)
          summary.received++
          break

        case 'push':
          await remote.put(action.syncId, action.content, action.expected)
          base[action.syncId] = await hashContent(action.content)
          summary.sent++
          break

        case 'deleteLocal':
          await local.remove(action.syncId)
          delete base[action.syncId]
          summary.deletedHere++
          break

        case 'deleteRemote':
          await remote.put(action.syncId, null, action.expected)
          delete base[action.syncId]
          summary.deletedThere++
          break

        case 'conflict': {
          // This device's version keeps the id; the other one becomes a copy
          // on both sides, named after the device it came from.
          const copyId = newSyncId()
          const title = `${codec.title(action.remote)} (from ${action.device ?? 'other device'})`
          const copy = codec.copyAs(action.remote, copyId, title)

          await local.write(copyId, copy)
          await remote.put(copyId, copy, null)
          base[copyId] = await hashContent(copy)

          await remote.put(action.syncId, action.local, action.expected)
          base[action.syncId] = await hashContent(action.local)

          summary.copies.push(title)
          break
        }
      }
    }
    finished = true
  } finally {
    await options.saveBase(base, finished)
  }

  return summary
}
