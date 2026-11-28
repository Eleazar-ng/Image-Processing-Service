# Roadmap: Image Processing Service

Working rules: no decision is assumed, and the scope of every stage is discussed and reviewed before development starts. Testing and documentation happen inside each stage, not only at the end. At the end of each stage we produce a commit/PR file and an affected-files list, and update the Decision Log.

Sub-stages are proposed where a stage is large. The roadmap is a proposal that can be revised as we learn.

| Stage | Name | Status |
|---|---|---|
| 0 | Architecture and foundations | Complete |
| 1 | Project scaffolding and tooling | Complete |
| 2 | Database foundation | Complete |
| 3 | Authentication and roles | Complete |
| 4 | Storage and upload | Complete |
| 5 | Retrieval, listing, and admin | Complete |
| 6 | Transformation engine | In review |
| 7 | Async processing | Not started |
| 8 | Caching and rate limiting | Not started |
| 9 | Hardening | Not started |
| 10 | Final documentation and polish | Not started |

---

## Stage 0: Architecture and foundations (complete)

Stack, infrastructure, and behavior decisions; architecture; data model; API surface; roadmap; Decision Log.

## Stage 1: Project scaffolding and tooling

- NestJS project with Fastify, strict TypeScript, ESLint and Prettier, pnpm
- Structure for the API and worker entry points
- Zod-validated configuration
- Docker Compose (PostgreSQL, Redis; SeaweedFS for object storage, D-065)
- GitHub Actions CI (lint, build, test)
- `nestjs-pino` logging, health check endpoint, Swagger setup
- Test setup (Vitest; Testcontainers moves to Stage 2, when a database exists)

## Stage 2: Database foundation

- Prisma 7 setup with the PostgreSQL driver adapter, Prisma module and service
- Initial schema (User, RefreshToken, Image, ImageVariant) and first migration
- Testcontainers PostgreSQL for e2e and database tests
- `GET /health/ready` with a database check
- Seed runner skeleton (the admin seeder arrives in Stage 3)
- commitlint (carried over from Stage 1)

## Stage 3: Authentication and roles

- Register, login, refresh, logout, and `GET /auth/me`; Argon2id hashing
- Access JWT plus rotating opaque refresh tokens with reuse detection
- Global JWT guard with `@Public()`, role guard with `@Roles()`, `@CurrentUser()`
- Admin seed script (environment-driven, idempotent)
- Zod request schemas, stable error codes, validation errors in Problem Details
- Rate limiting on auth routes moves to Stage 8; the admin audit approach is decided in Stage 5

## Stage 4: Storage and upload

- Storage module: S3-compatible client for R2 (SeaweedFS locally and in tests), `STORAGE_*` settings, readiness check
- `POST /api/v1/images`: multipart upload, 10 MiB limit, no queue
- Content-based validation: format allowlist, 50 megapixel ceiling, full decode check
- Image record creation: sanitized filename, as-displayed dimensions, SHA-256 checksum
- Consistency: stored object removed if the record cannot be saved
- E2E tests against real PostgreSQL and SeaweedFS containers

## Stage 5: Retrieval, listing, and admin

- `GET /api/v1/images` (cursor-paginated), `GET /images/:id`, `GET /images/:id/file` (streamed, ETag and 304, `?download=true`), `DELETE /images/:id` (soft delete)
- Owner-scoped access: other users', unknown, and deleted images answer 404
- Admin routes under `/api/v1/admin/images`: list with filters, view, download, soft-delete
- Admin audit events through structured logs
- New `Image(createdAt, id)` index (one migration)
- E2E tests for isolation, pagination, caching, download headers, and admin access

## Stage 6: Transformation engine

- Operation schemas (Zod), normalization into one canonical form, and a planner that works out the result size
- Sharp engine: crop, rotate, flip, mirror, resize, grayscale, sepia, blur, sharpen, text watermark, six output formats with quality and compression
- Auto-orient and metadata stripping
- Deterministic cache key and variant records; 201, 200, and 202 answers
- Inline execution with a concurrency cap (`503` with `Retry-After` when busy), failed and abandoned variants retried, a cap of 50 variants per image
- `POST /images/:id/transform`, `GET /images/:id/variants`, `GET /variants/:id`, `GET /variants/:id/file`, `DELETE /variants/:id`
- Fonts in the Dockerfile for the text watermark
- Unit tests with pixel-level checks and e2e tests for every operation, caching, recovery, and deletion

## Stage 7: Async processing

- BullMQ queue and worker app
- Routing rule (inline versus queued) with configurable thresholds
- Retries with backoff, idempotent jobs, failed-job handling
- Status polling
- Cleanup job for soft-deleted images and their R2 objects
- Decide: cleanup retention period

## Stage 8: Caching and rate limiting

- Redis lookup and short-lived locks for duplicate requests
- HTTP caching headers (`Cache-Control`, `ETag`)
- Tiered, Redis-backed rate limits with stricter limits on transformation and authentication routes (login, register, refresh)
- Decide: rate-limit values

## Stage 9: Hardening

- Full e2e coverage of critical flows
- Security review (auth, uploads, ownership, admin isolation)
- Consistent error handling and validation review
- Load and benchmark checks to tune routing thresholds

## Stage 10: Final documentation and polish

- README, setup guide, and complete Swagger documentation
- Final Decision Log review
- Scope the deferred items: GET-style transformations, presigned uploads, CDN, email verification and password reset, OpenTelemetry, HEIC support, animated image support
