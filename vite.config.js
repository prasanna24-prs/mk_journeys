import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const apiTarget = process.env.VITE_API_PROXY_TARGET || env.VITE_API_PROXY_TARGET || 'http://127.0.0.1:3000';
  return {
    plugins: [react()],
    server: {
      port: 5173,
      host: true,
      proxy: {
        '/api': {
          target: apiTarget,
          changeOrigin: true,
          configure: (proxy) => {
            proxy.on('error', (err, req, res) => {
              console.error(`[vite proxy error] ${req.method} ${req.url} -> ${apiTarget}: ${err.message}`);
              if (res && !res.headersSent && typeof res.writeHead === 'function') {
                res.writeHead(503, {
                  'Content-Type': 'application/json; charset=utf-8',
                  'Cache-Control': 'no-store'
                });
                res.end(JSON.stringify({
                  message: 'The booking API service is temporarily unavailable. Please verify the backend server is running.',
                  code: 'API_SERVICE_UNAVAILABLE'
                }));
              }
            });
          }
        }
      }
    }
  };
});
