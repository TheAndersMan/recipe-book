/**
 * The Firebase web config. Not secret — it identifies the project, the same
 * way every Firebase website ships it in its public JavaScript. Access is
 * controlled by sign-in and by firestore.rules, which only admit one account.
 */
export const FIREBASE_CONFIG = {
  apiKey: 'AIzaSyD0jBQz7lGlV2VzLb2UU2ICmZHegn9hqfE',
  projectId: 'recipe-book-95aaa'
}

export function isSyncConfigured(): boolean {
  return Boolean(FIREBASE_CONFIG.apiKey && FIREBASE_CONFIG.projectId)
}
