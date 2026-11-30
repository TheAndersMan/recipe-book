import { createWebApi } from './api'

// Its own module, imported before the app: ES modules run in import order, and
// the shared components read window.api.platform as they load.
window.api = createWebApi()
