import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { createAppContext, createRequestHandler } from './server/index.js';
import { toUserFriendlyError } from './server/errorUtils.js';

function embeddedWorkspaceBackendPlugin(): Plugin {
  const attachMiddleware = (
    middlewares: {
      use: (
        fn: (
          req: import('node:http').IncomingMessage,
          res: import('node:http').ServerResponse,
          next: () => void,
        ) => void,
      ) => void;
    },
  ) => {
    const ctx = createAppContext(process.cwd());
    const handler = createRequestHandler(ctx);
    middlewares.use((req, res, next) => {
      if (!req.url?.startsWith('/api/')) {
        next();
        return;
      }
      void handler(req, res).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              error: toUserFriendlyError(err, 'The workspace server encountered an unexpected issue.'),
            }),
          );
        }
      });
    });
  };

  return {
    name: 'embedded-workspace-backend',
    configureServer(server) {
      attachMiddleware(server.middlewares);
    },
    configurePreviewServer(server) {
      attachMiddleware(server.middlewares);
    },
  };
}

const useExternalProxy = process.env.VITE_EXTERNAL_BACKEND === 'true';

export default defineConfig({
  plugins: useExternalProxy ? [react()] : [react(), embeddedWorkspaceBackendPlugin()],
  server: {
    port: 5174,
    ...(useExternalProxy
      ? {
          proxy: {
            '/api': {
              target: 'http://localhost:3005',
              changeOrigin: true,
            },
          },
        }
      : {}),
  },
});
