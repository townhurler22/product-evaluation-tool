// Server-side p95 latency budgets per route template (§4.12), read by the ARC-42 latency alert.
// Routes not listed use DEFAULT_LATENCY_MS. Values are histogram bounds (src/modules/core/metrics.ts BUCKET_BOUNDS)
// so a p95 read from the histogram compares exactly.
export const DEFAULT_LATENCY_MS = 500;

export const LATENCY_BUDGETS_MS: Record<string, number> = {
  'GET /api/healthz': 50,
  'GET /api/readyz': 100,
  'GET /api/me': 50,                                  // PERF-B08 preamble ≤ 15 ms, plus headroom
  'POST /api/fh/ideas': 100,                          // PERF-B01
  'GET /api/fh/ideas/:id': 80,                        // PERF-B04 server half
  'GET /api/fh/ideas': 150,                           // PERF-B05
  'GET /api/fh/ideas/:id/matches': 50,                // PERF-B18
  'POST /api/fh/ideas/export': 5000,                  // PERF-B21 completes ≤ 5 s
  'POST /api/fh/ideas/publish': 3000,                 // up to 50 ideas, one transaction each
  'POST /api/fh/people/erase': 3000,
  'POST /api/jb/boards/:id/ops': 80,                  // PERF-B15
  'GET /api/jb/boards/:id/content': 300,              // PERF-B12 server half
  'GET /api/jb/boards/:id/overlay': 150,              // PERF-B16
  'POST /api/jb/boards/:id/nodes/:nodeId/journey-sync': 500, // PERF-B19
  'POST /api/jb/boards/import': 3000,
  'POST /api/jb/boards/export': 2000,
  'POST /api/jb/boards/:id/images': 2500,             // server-side downscale and re-encode
  'GET /api/share/:token/fh/forum': 300,              // PERF-B20
  'GET /api/share/:token/fh/forum/posts': 300,
  'GET /api/share/:token/fh/forum/roadmap': 300,
  'POST /api/share/:token/fh/posts': 2500,            // screenshots are re-encoded
  'POST /api/ingest/fh/v1/call-requests': 250,        // ING-22
  'POST /api/ingest/fh/v1/support-submissions': 2500, // screenshots
  'POST /api/internal/jobs/drain': 30000,             // job bodies run inside it
  'POST /api/core/admin/health/check': 5000,
  'POST /api/auth/magic-link': 2500,                  // waits for the email provider
};

export const latencyBudget = (route: string): number => LATENCY_BUDGETS_MS[route] ?? DEFAULT_LATENCY_MS;
