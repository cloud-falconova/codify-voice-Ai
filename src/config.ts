import { randomBytes } from 'node:crypto';

export interface AppConfig {
  port: number;
  host: string;
  databasePath: string;
  secretKey: Buffer;
  cookieSecure: boolean;
  workerInline: boolean;
  publicBaseUrl: string;
  env: 'development' | 'test' | 'production';
  /** Webhook/HTTP-action egress: private targets allowed only in dev/test. */
  allowPrivateEgress: boolean;
  allowInsecureEgress: boolean;
}

function parseEnv(value: string | undefined): AppConfig['env'] {
  if (value === 'production' || value === 'test') return value;
  return 'development';
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const env = parseEnv(process.env.NODE_ENV);
  const rawKey = process.env.APP_SECRET_KEY;
  let secretKey: Buffer;
  if (rawKey && rawKey !== 'REPLACE_WITH_RANDOM_BASE64_32_BYTES') {
    secretKey = Buffer.from(rawKey, 'base64');
    if (secretKey.length < 32) throw new Error('APP_SECRET_KEY must decode to at least 32 bytes');
  } else if (env === 'production') {
    throw new Error('APP_SECRET_KEY is required in production');
  } else {
    // Ephemeral dev key: sessions and encrypted secrets do not survive restarts.
    secretKey = randomBytes(32);
  }
  const port = Number(process.env.PORT ?? 3000);
  return {
    port,
    host: process.env.HOST ?? '127.0.0.1',
    databasePath: process.env.DATABASE_PATH ?? './data/codify.db',
    secretKey,
    cookieSecure: process.env.COOKIE_SECURE === '1',
    workerInline: process.env.WORKER_INLINE !== '0',
    publicBaseUrl: process.env.PUBLIC_BASE_URL ?? `http://127.0.0.1:${port}`,
    env,
    allowPrivateEgress: env !== 'production' && process.env.ALLOW_PRIVATE_EGRESS === '1',
    allowInsecureEgress: env !== 'production' && process.env.ALLOW_PRIVATE_EGRESS === '1',
    ...overrides,
  };
}
