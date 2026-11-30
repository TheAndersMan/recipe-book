import './install-api'
import React from 'react'
import ReactDOM from 'react-dom/client'
import App from '../renderer/src/App'
import '../renderer/src/styles.css'
import './phone.css'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  // Caches the app itself so it opens with no connection. See sw in vite.web.config.ts.
  void navigator.serviceWorker.register('/sw.js')
}

// Asks the browser not to clear recipes under storage pressure. Home-screen
// apps on iOS are already exempt from Safari's seven-day cleanup.
void navigator.storage?.persist?.()
