import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { resolveApiBaseUrl } from './src/config/runtimeConfig.js';

// https://vite.dev/config/
export default defineConfig(({ command, mode }) => {
  if (command === 'build' && mode === 'production') {
    const fileEnv = loadEnv(mode, process.cwd(), 'VITE_');
    const rawApiUrl = process.env.VITE_API_URL || fileEnv.VITE_API_URL || '';
    resolveApiBaseUrl({ rawUrl: rawApiUrl, isProd: true });
  }

  return {
    plugins: [react()],
    server: {
      port: 3000,
    },
  };
});
