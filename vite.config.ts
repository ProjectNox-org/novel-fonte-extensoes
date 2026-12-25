import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react-swc';
import path from 'path';
import { fileURLToPath } from 'url';
import tailwindcss from '@tailwindcss/vite';
import { proxyHandlerMiddle, proxySettingMiddleware } from './proxy';
import { webviewFetchMiddleware } from './webviewProxy';

const dirname = path.dirname(fileURLToPath(import.meta.url));

// https://vitejs.dev/config/
export default defineConfig({
  define: {
    global: 'globalThis',
  },
  plugins: [
    tailwindcss(),
    react({ devTarget: 'es5' }),
    {
      name: 'proxy',
      configureServer: server => {
        server.middlewares.use('/settings', proxySettingMiddleware);
        server.middlewares.use('/webview-fetch', webviewFetchMiddleware);
        server.middlewares.use('/https:', proxyHandlerMiddle);
        server.middlewares.use('/http:', proxyHandlerMiddle);
      },
    },
  ],
  resolve: {
    alias: {
      '@': path.resolve(dirname, './src'),
      '@plugins': path.resolve(dirname, './plugins'),
      '@libs': path.resolve(dirname, './src/libs'),
      buffer: 'buffer',
    },
  },
  server: {
    port: 3000,
    open: true,
  },
});
