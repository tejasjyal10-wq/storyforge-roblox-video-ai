# Change log — Stage 1C.2 PostgreSQL integration

## Final integration candidate

- Connected root `server.js` job creation and status polling to the existing PostgreSQL job store/runtime/bridge.
- Reused the repository's shared PostgreSQL pool instead of opening a duplicate pool.
- Kept existing database schema and route contracts unchanged.
- Added persisted attempt/event tracking for provider submissions, queue-full retries, failures, and completions.
- Added safe restart recovery, including resuming explicitly recorded queue-full retries and refusing to re-send ambiguous provider submissions.
- Added a database readiness signal to `/api/health` and the Production health check.
- Added Production page resume monitoring for the current story's last job after a page refresh.
- Added server-route, frontend-contract, database lifecycle, and HTTP-handler integration tests.

## Verification boundary

The packaged test suite was run with Node's built-in test runner and mock database/provider objects. Live Neon, live Agnes generation, and Render deployment remain to be tested after upload and approved deployment.
