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

/**
 * One document per recipe at users/{uid}/recipes/{syncId}, holding the whole
 * markdown file as a string. A deleted recipe stays behind as a tombstone
 * (`deleted: true`, no markdown) so other devices learn about the delete.
 */
export class FirestoreRecipes implements RemoteSide {
  constructor(
    private readonly uid: string,
    private readonly token: () => Promise<string>,
    private readonly device: string
  ) {}

  private get collection(): string {
    return (
      `https://firestore.googleapis.com/v1/projects/${FIREBASE_CONFIG.projectId}` +
      `/databases/(default)/documents/users/${this.uid}/recipes`
    )
  }

  private async request(url: string, init: RequestInit = {}): Promise<Response> {
    let response: Response
    try {
      response = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(20_000),
        headers: {
          ...(init.headers ?? {}),
          Authorization: `Bearer ${await this.token()}`,
          'Content-Type': 'application/json'
        }
      })
    } catch (error) {
      if (error instanceof SignedOutError) throw error
      throw new Error('Couldn’t reach Firebase. Check your connection.')
    }
    if (response.ok) return response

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

  async list(): Promise<RemoteEntry[]> {
    const entries: RemoteEntry[] = []
    let pageToken = ''

    do {
      const query = new URLSearchParams({ pageSize: '300' })
      if (pageToken) query.set('pageToken', pageToken)
      const page = (await (await this.request(`${this.collection}?${query}`)).json()) as {
        documents?: FirestoreDocument[]
        nextPageToken?: string
      }

      for (const doc of page.documents ?? []) {
        const fields = doc.fields ?? {}
        entries.push({
          syncId: doc.name.split('/').pop()!,
          content: fields.deleted?.booleanValue ? null : (fields.markdown?.stringValue ?? null),
          device: fields.device?.stringValue,
          updateTime: doc.updateTime
        })
      }
      pageToken = page.nextPageToken ?? ''
    } while (pageToken)

    return entries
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

    await this.request(`${this.collection}/${syncId}?${precondition}`, {
      method: 'PATCH',
      body: JSON.stringify({ fields })
    })
  }
}
