/**
 * The Firebase web config. Not secret — it identifies the project, the same
 * way every Firebase website ships it in its public JavaScript. Access is
 * controlled by sign-in and by firestore.rules, which only admit one account.
 */
export const FIREBASE_CONFIG = {
  apiKey: '',
  projectId: ''
}

export function isSyncConfigured(): boolean {
  return Boolean(FIREBASE_CONFIG.apiKey && FIREBASE_CONFIG.projectId)
}
