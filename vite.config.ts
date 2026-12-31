import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import generouted from '@generouted/react-router/plugin'
import { cloudflare } from '@cloudflare/vite-plugin'
import { deepspaceBuild } from 'deepspace/build'

export default defineConfig({
  plugins: [
    react(),
    generouted(),
    // Applies the app's static headers and redirects in local runs too.
    cloudflare({ experimental: { headersAndRedirectsDevModeSupport: true } }),
    // Owns the app-id define, the client dedupe list, and removal of the
    // preview `.dev.vars` the Cloudflare plugin drops next to the built
    // worker in plaintext.
    deepspaceBuild({ appDir: fileURLToPath(new URL('.', import.meta.url)) }),
  ],
  optimizeDeps: {
    // Client components only, so worker modules (actions, cron) stay out.
    // Dev-only; `vite build` ignores optimizeDeps.
    entries: ['./index.html', './src/**/*.tsx'],
  },
})
