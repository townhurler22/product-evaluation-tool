// Environment for the local E2E server. Every variable the app reads is set explicitly; an empty string keeps a value
// in .env.local from being loaded (Next.js treats a variable that is already set, even empty, as set).
export const E2E_PORT = 3211;
export const E2E_APP_SECRET = 'e2e-local-only-secret-0123456789abcdefghij';
export const E2E_OWNER_EMAIL = 'owner@example.com';

export const E2E_ENV: Record<string, string> = {
  DATABASE_URL: 'pglite:memory',
  DATABASE_URL_DIRECT: '',
  APP_SECRET: E2E_APP_SECRET,
  CRON_SECRET: 'e2e-local-cron',
  OWNER_EMAIL: E2E_OWNER_EMAIL,
  RESEND_API_KEY: '',
  MAIL_FROM: '',
  DEMO_MODE: '1',
  SUPABASE_URL: '',
  SUPABASE_SERVICE_ROLE_KEY: '',
  SUPABASE_JWT_SECRET: '',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: '',
  INGEST_MASTER_KEY: 'e2e-dummy-ingest-master-key-0123456789abcdef',
  INGEST_ENVIRONMENT: 'staging',
  APP_ORIGIN: `http://localhost:${E2E_PORT}`,
  STORAGE_BUCKET: 'files',
  DB_POOL_SIZE: '10',
  NEXT_TELEMETRY_DISABLED: '1',
};
