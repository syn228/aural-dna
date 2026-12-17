import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { apiPlugin } from './dev/vitePluginApi.ts'

export default defineConfig({
  // apiPlugin serves frontend/api (the Vercel Functions) at /api in
  // `npm run dev` and `npm run preview`; see dev/vitePluginApi.ts.
  plugins: [react(), apiPlugin()],
  server: {
    host: '127.0.0.1', // Spotify accepts http://127.0.0.1 (not localhost) as a redirect URI
    port: 5173,
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
  },
})
