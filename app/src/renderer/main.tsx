/**
 * Renderer entry (electron-vite renderer target).
 *
 * React 19 + plain CSS. No state library: the App holds the snapshot and hands
 * it down through one context (BUILD.md §1 — the main process is the only state
 * owner).
 */

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'

import './styles/global.css'
import './styles/layout.css'
import './styles/sidebar.css'
import './styles/library.css'
import './styles/detail.css'
import './styles/tasks.css'
import './styles/settings.css'
import './styles/dialogs.css'

const container = document.getElementById('root')
if (!container) throw new Error('renderer: #root not found')

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>
)
