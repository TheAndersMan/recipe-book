import { FIREBASE_CONFIG } from './firebase-config'
import { RemoteChangedError, type RemoteEntry, type RemoteSide } from './sync'

/**
 * Firebase over plain REST rather than the SDK. Sync is a handful of requests
 * when you press a button — none of the SDK's live listeners or offline cache
 * are wanted — and plain fetch runs unchanged in Electron's main process and
 * in a phone browser, which lets both share this file.
 */

export interface Session {
  uid: string
  email: string
  idToken: string
  refreshToken: string
  /** Epoch ms after which idToken must be refreshed. */
  expiresAt: number
}

const AUTH_ERRORS: Record<string, string> = {
  INVALID_LOGIN_CREDENTIALS: 'That email and password don’t match.',
  INVALID_PASSWORD: 'That email and password don’t match.',
  EMAIL_NOT_FOUND: 'That email and password don’t match.',
  INVALID_EMAIL: 'That doesn’t look like an email address.',
  USER_DISABLED: 'That account has been disabled in Firebase.',
  TOKEN_EXPIRED: 'You’ve been signed out. Sign in again in Settings.',
  INVALID_REFRESH_TOKEN: 'You’ve been signed out. Sign in again in Settings.',
  USER_NOT_FOUND: 'That account no longer exists in Firebase.'
}

export class SignedOutError extends Error {}

async function authRequest(url: string, init: RequestInit): Promise<Record<string, unknown>> {
  let response: Response
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) })
  } catch {
    throw new Error('Couldn’t reach Firebase. Check your connection.')
  }
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>
  if (response.ok) return body

  const raw = String((body.error as { message?: string } | undefined)?.message ?? response.status)
  // Messages arrive as "CODE" or "CODE : detail".
  const code = raw.split(' ')[0]
  const friendly = AUTH_ERRORS[code]
  if (code === 'TOKEN_EXPIRED' || code === 'INVALID_REFRESH_TOKEN' || code === 'USER_NOT_FOUND') {
    throw new SignedOutError(friendly)
  }
  if (code.startsWith('TOO_MANY_ATTEMPTS')) {
    throw new Error('Too many attempts. Wait a few minutes and try again.')
  }
  throw new Error(friendly ?? `Firebase sign-in failed (${raw}).`)
}

export async function signIn(email: string, password: string): Promise<Session> {
  const body = await authRequest(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${FIREBASE_CONFIG.apiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: email.trim(), password, returnSecureToken: true })
    }
  )
  return {
    uid: String(body.localId),
    email: String(body.email),
    idToken: String(body.idToken),
    refreshToken: String(body.refreshToken),
    expiresAt: Date.now() + Number(body.expiresIn ?? 3600) * 1000
  }
}

export async function refreshSession(refreshToken: string, email: string): Promise<Session> {
  const body = await authRequest(
    `https://securetoken.googleapis.com/v1/token?key=${FIREBASE_CONFIG.apiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken })
    }
  )
  return {
    uid: String(body.user_id),
    email,
    idToken: String(body.id_token),
    refreshToken: String(body.refresh_token ?? refreshToken),
    expiresAt: Date.now() + Number(body.expires_in ?? 3600) * 1000
  }
}

interface FirestoreDocument {
  name: string
  updateTime: string
  fields?: Record<string, { stringValue?: string; booleanValue?: boolean }>
}

type Token = () => Promise<string>

function documentsUrl(uid: string, collection: string): string {
  return (
    `https://firestore.googleapis.com/v1/projects/${FIREBASE_CONFIG.projectId}` +
    `/databases/(default)/documents/users/${uid}/${collection}`
  )
}

/**
 * One authenticated Firestore REST call, with failures turned into messages a
 * person can act on. `missingOk` lets a delete of something already gone
 * count as done.
 */
async function firestoreRequest(
  token: Token,
  url: string,
  init: RequestInit = {},
  missingOk = false
): Promise<Response> {
  let response: Response
  try {
    response = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(20_000),
      headers: {
        ...(init.headers ?? {}),
        Authorization: `Bearer ${await token()}`,
        'Content-Type': 'application/json'
      }
    })
  } catch (error) {
    if (error instanceof SignedOutError) throw error
    throw new Error('Couldn’t reach Firebase. Check your connection.')
  }
  if (response.ok || (missingOk && response.status === 404)) return response

  const body = (await response.json().catch(() => ({}))) as {
    error?: { status?: string; message?: string }
  }
  const status = body.error?.status
  if (
    response.status === 409 ||
    status === 'FAILED_PRECONDITION' ||
    status === 'ALREADY_EXISTS' ||
    status === 'ABORTED'
  ) {
    throw new RemoteChangedError()
  }
  if (response.status === 401) throw new SignedOutError(AUTH_ERRORS.TOKEN_EXPIRED)
  if (response.status === 403) {
    throw new Error('Firebase refused access. Check that firestore.rules allows this account.')
  }
  throw new Error(`Firebase returned ${response.status}${body.error?.message ? `: ${body.error.message}` : ''}`)
}

/** Every document in a collection, following pages. */
async function listDocuments(token: Token, url: string): Promise<FirestoreDocument[]> {
  const documents: FirestoreDocument[] = []
  let pageToken = ''
  do {
    const query = new URLSearchParams({ pageSize: '300' })
    if (pageToken) query.set('pageToken', pageToken)
    const page = (await (await firestoreRequest(token, `${url}?${query}`)).json()) as {
      documents?: FirestoreDocument[]
      nextPageToken?: string
    }
    documents.push(...(page.documents ?? []))
    pageToken = page.nextPageToken ?? ''
  } while (pageToken)
  return documents
}

/**
 * One document per recipe at users/{uid}/recipes/{syncId}, holding the whole
 * markdown file as a string. A deleted recipe stays behind as a tombstone
 * (`deleted: true`, no markdown) so other devices learn about the delete.
 */
export class FirestoreRecipes implements RemoteSide {
  constructor(
    private readonly uid: string,
    private readonly token: Token,
    private readonly device: string
  ) {}

  private get collection(): string {
    return documentsUrl(this.uid, 'recipes')
  }

  async list(): Promise<RemoteEntry[]> {
    return (await listDocuments(this.token, this.collection)).map((doc) => {
      const fields = doc.fields ?? {}
      return {
        syncId: doc.name.split('/').pop()!,
        content: fields.deleted?.booleanValue ? null : (fields.markdown?.stringValue ?? null),
        device: fields.device?.stringValue,
        updateTime: doc.updateTime
      }
    })
  }

  async put(syncId: string, content: string | null, expected: string | null): Promise<void> {
    const precondition =
      expected === null
        ? 'currentDocument.exists=false'
        : `currentDocument.updateTime=${encodeURIComponent(expected)}`

    const fields: FirestoreDocument['fields'] = {
      deleted: { booleanValue: content === null },
      device: { stringValue: this.device }
    }
    if (content !== null) {
      fields.markdown = { stringValue: content }
      // Only for finding a recipe when browsing the Firebase console.
      const title = /^title:\s*"?(.*?)"?\s*$/m.exec(content)?.[1]
      if (title) fields.title = { stringValue: title }
    }

    await firestoreRequest(this.token, `${this.collection}/${syncId}?${precondition}`, {
      method: 'PATCH',
      body: JSON.stringify({ fields })
    })
  }
}

/** A queued import as Firestore holds it. */
export interface RemoteImport {
  id: string
  url?: string
  text?: string
  sourceUrl?: string
  addedAt: string
  /** Set by the Mac when it couldn't import this one. */
  error?: string
  updateTime: string
}

/**
 * Recipes waiting to be imported, at users/{uid}/imports/{id}. The phone adds
 * them; the Mac imports each one and deletes it, or marks it with the reason
 * it couldn't. A document disappearing is how the phone learns it worked.
 */
export class FirestoreImports {
  constructor(
    private readonly uid: string,
    private readonly token: Token,
    private readonly device: string
  ) {}

  private get collection(): string {
    return documentsUrl(this.uid, 'imports')
  }

  async list(): Promise<RemoteImport[]> {
    return (await listDocuments(this.token, this.collection)).map((doc) => {
      const fields = doc.fields ?? {}
      return {
        id: doc.name.split('/').pop()!,
        url: fields.url?.stringValue,
        text: fields.text?.stringValue,
        sourceUrl: fields.sourceUrl?.stringValue,
        addedAt: fields.addedAt?.stringValue ?? doc.updateTime,
        error: fields.error?.stringValue,
        updateTime: doc.updateTime
      }
    })
  }

  /** Adding the same id twice is harmless: the second is already there. */
  async add(item: { id: string; url?: string; text?: string; sourceUrl?: string; addedAt: string }): Promise<void> {
    const fields: FirestoreDocument['fields'] = {
      addedAt: { stringValue: item.addedAt },
      device: { stringValue: this.device }
    }
    if (item.url) fields.url = { stringValue: item.url }
    if (item.text) fields.text = { stringValue: item.text }
    if (item.sourceUrl) fields.sourceUrl = { stringValue: item.sourceUrl }
    try {
      await firestoreRequest(this.token, `${this.collection}/${item.id}?currentDocument.exists=false`, {
        method: 'PATCH',
        body: JSON.stringify({ fields })
      })
    } catch (error) {
      if (!(error instanceof RemoteChangedError)) throw error
    }
  }

  /** Records why an import failed, leaving the rest of the document alone. */
  async fail(id: string, message: string): Promise<void> {
    await firestoreRequest(
      this.token,
      `${this.collection}/${id}?updateMask.fieldPaths=error&currentDocument.exists=true`,
      { method: 'PATCH', body: JSON.stringify({ fields: { error: { stringValue: message } } }) }
    )
  }

  async remove(id: string): Promise<void> {
    await firestoreRequest(this.token, `${this.collection}/${id}`, { method: 'DELETE' }, true)
  }
}
