import 'dotenv/config';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { Server as SocketIOServer } from 'socket.io';
import {
  createAuthHelpers,
  createRateLimiter,
  isAuthorizedSocketConnection,
  isLocalHost,
} from './server/auth.ts';
import { HeatingMqttBridge } from './server/mqttBridge.ts';
import { createHeatingRouter } from './server/heatingRoutes.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const NGINX_PORT = process.env.NGINX_PORT?.trim();
const DEFAULT_PORT = Number(process.env.DEFAULT_APP_PORT || 3000);
const RAW_PORT = process.env.PORT?.trim();
const PARSED_PORT = RAW_PORT ? Number(RAW_PORT) : NaN;
const PORT =
  RAW_PORT && RAW_PORT !== NGINX_PORT && Number.isFinite(PARSED_PORT) && PARSED_PORT > 0
    ? PARSED_PORT
    : DEFAULT_PORT;
const RAW_HOST = process.env.HOST?.trim() || '127.0.0.1';
const HEATING_API_KEY = process.env.HEATING_API_KEY?.trim() || '';
const IS_SANDBOX_DEV_PREVIEW =
  process.env.NODE_ENV !== 'production' && Boolean(process.env.CONTROL_PLANE_PORT);

// AI Studio dev sandbox injects HOST=0.0.0.0 without .env; fall back to 127.0.0.1 there,
// while strictly requiring HEATING_API_KEY for non-localhost bind everywhere else.
const HOST =
  RAW_HOST === '0.0.0.0' && !HEATING_API_KEY && IS_SANDBOX_DEV_PREVIEW ? '127.0.0.1' : RAW_HOST;
const IS_LOCALHOST = isLocalHost(HOST);

if (!IS_LOCALHOST && !HEATING_API_KEY) {
  console.error(`HEATING_API_KEY kötelező, ha HOST=${HOST} (nem-localhost kötés)`);
  process.exit(1);
}

if (!HEATING_API_KEY && IS_LOCALHOST) {
  console.warn('FIGYELEM: HEATING_API_KEY nincs beállítva, csak localhost');
}

const rawFrontendOrigins = process.env.FRONTEND_ORIGIN || 'http://localhost:3000';
const FRONTEND_ORIGINS = rawFrontendOrigins
  .split(',')
  .map((o) => o.trim())
  .filter((o) => Boolean(o) && o !== '*');

if (FRONTEND_ORIGINS.length === 0) {
  FRONTEND_ORIGINS.push('http://localhost:3000');
}

async function startServer(): Promise<void> {
  const app = express();
  const httpServer = http.createServer(app);

  app.use(
    cors({
      origin: FRONTEND_ORIGINS,
      methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
      credentials: true,
    })
  );
  app.use(express.json());
  app.use('/api', createRateLimiter(60_000, 240));

  const io = new SocketIOServer(httpServer, {
    cors: {
      origin: FRONTEND_ORIGINS,
      methods: ['GET', 'POST'],
      allowedHeaders: ['Content-Type', 'Authorization'],
      credentials: true,
    },
  });

  const mqttBridge = new HeatingMqttBridge(io);
  const auth = createAuthHelpers({
    host: HOST,
    apiKey: HEATING_API_KEY,
    onUnauthorized: (req) =>
      mqttBridge.logBackendEvent(
        'WARN',
        'API_401',
        `Unauthorized ${req.method} ${req.originalUrl} IP=${req.ip || req.socket?.remoteAddress || 'unknown'}`
      ),
  });

  // Socket.IO kapcsolatok hitelesítése ugyanazzal a kulccsal, mint a REST API
  io.use((socket, next) => {
    if (
      !isAuthorizedSocketConnection(
        socket.handshake.auth,
        socket.handshake.headers.authorization,
        auth.apiKey
      )
    ) {
      mqttBridge.logBackendEvent(
        'WARN',
        'SOCKET_401',
        `Unauthorized Socket.IO connection IP=${socket.handshake.address}`
      );
      next(new Error('Unauthorized'));
      return;
    }
    next();
  });

  mqttBridge.connect();

  io.on('connection', (socket) => {
    socket.emit('mqtt-stats', mqttBridge.getMqttStats());
    // Új kliens csatlakozásakor átküldjük az ismert eszközök aktuális ESP státuszát
    for (const state of mqttBridge.getAllStates()) {
      const statusData = state.lastStatus ?? state.status;
      if (!statusData) continue;
      socket.emit('heating-update', {
        id: state.id,
        type: 'status',
        topic: `futes/${state.id}/status`,
        receivedAt: new Date(state.lastUpdatedAt).toISOString(),
        data: statusData,
        state,
      });
    }
  });

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      mqttConnected: mqttBridge.isConnected(),
    });
  });

  app.get('/api/mqtt/stats', auth.requireGetAuth, (_req, res) => {
    res.json(mqttBridge.getMqttStats());
  });

  app.use(
    '/api/heating',
    createHeatingRouter(mqttBridge, {
      host: auth.host,
      apiKey: auth.apiKey,
    })
  );

  // Fejlesztői környezetben Vite middleware, élesben statikus dist kiszolgálás
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  httpServer.listen(PORT, HOST, () => {
    mqttBridge.logBackendEvent('INFO', 'SERVER_START', `Listening on ${HOST}:${PORT}`);
    if (HOST === '0.0.0.0') {
      console.warn(
        `FIGYELEM: Listening on 0.0.0.0:${PORT} - külső hálózatról is elérhető, auth kötelező!`
      );
    } else {
      console.log(`Listening on ${HOST}:${PORT} (localhost only)`);
    }
  });

  const shutdown = () => {
    mqttBridge.disconnect();
    httpServer.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

startServer().catch((err) => {
  console.error('[SERVER] Indítási hiba:', err);
  process.exit(1);
});
