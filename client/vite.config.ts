import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // shared/skills.json lives one level above the client.
  server: { fs: { allow: ['..'] } },
})
