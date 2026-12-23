import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import './app.css'
import { installUmamiBeforeSend } from './public/analytics.ts'
import { installTopicClickTracking } from './public/topic-analytics.ts'
import App from './App.tsx'

// #474: umami sends the first pageview once the document is complete, which is after this module.
// The tracker looks the hook up by name at send time, so it has to exist before then.
installUmamiBeforeSend()
installTopicClickTracking()

void import('./fonts.css')

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

requestAnimationFrame(() => {
  document.getElementById('app-boot')?.remove()
  document.getElementById('boot-style')?.remove()
})
