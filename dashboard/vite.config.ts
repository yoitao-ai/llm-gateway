import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Built files are served by the gateway at /dashboard/. `vite dev` proxies the
// admin API to a gateway on :8080.
export default defineConfig({
  root: import.meta.dirname,
  base: '/dashboard/',
  plugins: [react(), tailwindcss()],
  server: { proxy: { '/admin': 'http://127.0.0.1:8080' } },
});
