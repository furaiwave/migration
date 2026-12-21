import { webAccess, type WebAccess } from './web-access';
import { setSqliteFiles, type SqliteFiles } from './sqlite-files';
import { setDbfFiles, type DbfFiles } from './dbf-files';
import { NestFactory } from '@nestjs/core';
import type { Server } from 'node:http';
import {
  ValidationPipe,
  type LogLevel,
  type INestApplication,
} from '@nestjs/common';
import { json } from 'express';
import type { NextFunction, Request, Response } from 'express';
import { AppModule } from './app.module';

/** Serves the built web client by URL path; undefined when there is no such file. */
export type ClientFiles = (urlPath: string) => Buffer | undefined;

export interface ServerOptions {
  readonly host: string;
  readonly port: number;
  /** Pages allowed to call the API (the Origin header of their requests). */
  readonly origins: readonly string[];
  /** When set, the client is served from the same address as the API. */
  readonly client?: ClientFiles;
  readonly access?: WebAccess;
  readonly logger?: LogLevel[];
  /** Desktop only: resolves SQLite file tokens. Absent in the web deployment, which refuses SQLite. */
  readonly sqliteFiles?: SqliteFiles;
  /** Desktop only: DBF tables edited in place. Absent in the web deployment, which refuses editing. */
  readonly dbfFiles?: DbfFiles;
  readonly dbfBackupRoot?: string;
}

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * The page may talk only to the address it came from: no third-party scripts, styles, fonts or
 * connections, so table data cannot be sent anywhere else, even by injected markup.
 * 'wasm-unsafe-eval' lets the offline SQL engines (sql.js, PGlite) compile their WebAssembly.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "connect-src 'self'",
  "img-src 'self' data: blob:",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

function serveClient(files: ClientFiles) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    // The API lives under /dbf; everything else may be a client file.
    if (req.path === '/dbf' || req.path.startsWith('/dbf/')) return next();
    const urlPath = req.path === '/' ? '/index.html' : req.path;
    const body = files(urlPath);
    if (!body) return next();
    const ext = urlPath.slice(urlPath.lastIndexOf('.')).toLowerCase();
    res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader(
      'Content-Type',
      CONTENT_TYPES[ext] ?? 'application/octet-stream',
    );
    // Built assets carry a content hash in their name; the page itself must be fetched fresh.
    res.setHeader(
      'Cache-Control',
      urlPath.startsWith('/assets/')
        ? 'public, max-age=31536000, immutable'
        : 'no-cache',
    );
    res.end(req.method === 'HEAD' ? undefined : body);
  };
}

export async function startServer(options: ServerOptions) {
  setSqliteFiles(options.sqliteFiles ?? null);
  setDbfFiles(options.dbfFiles ?? null, options.dbfBackupRoot ?? '');
  const app = await NestFactory.create<INestApplication<Server>>(
    AppModule,
    options.logger ? { logger: options.logger } : {},
  );
  app.enableShutdownHooks();
  if (options.access) app.use(webAccess(options.access));
  // Table rows, plans and statuses must never land in a browser's disk cache.
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.path === '/dbf' || req.path.startsWith('/dbf/')) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
    }
    next();
  });
  const origins = options.origins;

  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  );

  // Origin checks prevent cross-site browser actions; web mode also requires authentication.
  // CORS only hides responses; a plain form POST from another site would still run. Refuse it outright.
  // Requests without an Origin header (curl, scripts on this machine) are not from a web page and pass.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin && !origins.includes(origin)) {
      // The client still gets to read why, instead of a bare network error.
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.status(403).json({
        statusCode: 403,
        message: `The backend does not accept requests from ${origin}. Open the application at ${origins[0]} or add this address to CLIENT_ORIGINS and restart the backend.`,
      });
      return;
    }
    next();
  });
  app.enableCors({ origin: [...origins] });

  // A terabyte can take hours to transfer. Limit idle time for uploads and
  // keep the usual request-body deadline for all other routes.
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const largeUpload =
      req.method === 'POST' &&
      ['/dbf/parse-multiple', '/dbf/tools/integrity'].includes(req.path);
    const timedOut = () => {
      if (!req.complete) req.destroy();
    };
    const timer = largeUpload
      ? undefined
      : setTimeout(timedOut, 300_000).unref();
    if (largeUpload) req.setTimeout(120_000, timedOut);
    req.once('close', () => {
      clearTimeout(timer);
      if (largeUpload) {
        req.removeListener('timeout', timedOut);
        req.setTimeout(0);
      }
    });
    next();
  });

  if (options.client) app.use(serveClient(options.client));

  // SQL scripts have a separate, bounded request budget. Other routes keep their default limit.
  const sqlBodyParser = json({ limit: '512kb' });
  app.use(
    '/dbf/native/query',
    (req: Request, res: Response, next: NextFunction) =>
      sqlBodyParser(req, res, next),
  );

  app.getHttpServer().requestTimeout = 0;
  await app.listen(options.port, options.host);
  return app;
}
