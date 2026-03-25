import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',  // bind to 127.0.0.1 so Spotify accepts it as redirect URI
    port: 5173,
    proxy: {
      // All /api requests forwarded to the FastAPI backend
      '/api': {
        target: 'http://127.0.0.1:8000',
        changeOrigin: true,
        // Forward cookies (needed for session_id HttpOnly cookie)
        configure: (proxy) => {
          proxy.on('proxyRes', (proxyRes) => {
            // Allow Set-Cookie from backend to reach the browser
            const setCookie = proxyRes.headers['set-cookie']
            if (setCookie) {
              proxyRes.headers['set-cookie'] = setCookie.map(c =>
                c.replace(/; secure/gi, '')
              )
            }
          })
        },
      },
    },
  },
})
