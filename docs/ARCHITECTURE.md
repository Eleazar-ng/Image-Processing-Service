# Architecture: Image Processing Service

Companion to [DECISION_LOG.md](./DECISION_LOG.md). Decision IDs (D-xxx) refer to that file.

## 1. System overview

A backend service where authenticated users upload images, apply transformations, and retrieve results in different formats. Built as a modular monolith (D-018) with two entry points that share the same modules.

### Components

| Component | Technology | Responsibility |
|---|---|---|
| **API app** | NestJS on Fastify (D-001) | HTTP endpoints, authentication, validation, rate limiting, enqueueing jobs, inline processing for cheap operations |
| **Worker app** | NestJS standalone + BullMQ (D-011) | Runs queued transformation jobs with Sharp; can be scaled independently |
| **PostgreSQL** | Prisma (D-004, D-005) | Users, refresh tokens, images, image variants |
| **Redis** | (D-010) | BullMQ backend, cache lookups and locks, rate-limit counters |
| **Object storage** | Cloudflare R2 via S3 API; SeaweedFS locally (D-007, D-065) | Original images and derived variants |

### API app modules

Auth, Users, Images, Transformations, Storage, Jobs, Cache, Health, Config. Image routes live in the Images module, with the admin routes beside them (D-031, D-082) and an Audit module for admin audit events (D-083).

## 2. Key flows

### Upload (D-008, D-026, D-027, D-067 to D-072)

No queue is involved: the request completes inline.

1. The client sends `POST /api/v1/images` as multipart with a bearer token, the image in the form field `file`.
2. The global guard authenticates the caller. The multipart parser enforces the 10 MiB limit while streaming, so an oversized file is cut off early (`413 FILE_TOO_LARGE`).
3. The file is buffered and inspected with Sharp **by its real content**: the format must be on the allowlist (`415 UNSUPPORTED_IMAGE_FORMAT` otherwise), the pixel count at most 50 million, and the image must decode fully (`422 INVALID_IMAGE` otherwise). The client's filename and declared type are ignored.
4. The original is stored untouched in R2 under `users/{userId}/images/{uuid}.{ext}`.
5. An `Image` record is saved with the sanitized filename, detected MIME type, size, as-displayed dimensions, and SHA-256 checksum. If this fails, the stored object is deleted again.
6. The metadata is returned (never the storage key or owner). Raw EXIF is not exposed (D-029).

### Retrieval and deletion (D-076 to D-081)

1. **List:** the guard authenticates the caller; the query is validated (`limit` 1 to 100, optional `cursor`). Rows are read newest first with one extra row to detect another page, scoped to the caller's undeleted images. The cursor encodes the last row's (`createdAt`, `id`), so new uploads never shift a page.
2. **File:** the caller's image is looked up (a miss is `404`). If `If-None-Match` matches the checksum ETag the answer is `304` and storage is not touched. Otherwise the original is streamed from storage with `ETag`, `Cache-Control: private, no-cache`, `nosniff`, and `Content-Disposition` (`inline`, or `attachment` for `?download=true`) named from the sanitized original with its extension corrected.
3. **Delete:** one conditional update sets `deletedAt`; the stored object stays until the cleanup job.
4. **Admin:** the same operations across all users, behind the `ADMIN` role, with deleted images reviewable and each action audited.

### Transform (D-009, D-016, D-030, D-087 to D-097)

Stage 6 runs everything inline. The queued path described in step 6 arrives in Stage 7.

1. The client sends `POST /api/v1/images/:id/transform` with `operations`, an optional `output`, and an optional `background`. The body is validated with Zod (unknown keys and repeated operations are rejected).
2. The caller's undeleted image is looked up (a miss is `404`).
3. The request is **normalized** into its canonical form: operations in the fixed order (crop, rotate, flip, mirror, resize, grayscale or sepia, blur, sharpen, watermark), defaults filled, colors lowercased, no-op rotations dropped, the original's format kept unless another is named. Contradictory combinations are `400 INVALID_TRANSFORMATION`.
4. The request is **planned** against the displayed size: crop bounds, rotation growth, and the exact resize target are worked out, so a crop outside the image or a too-large result is rejected (`422`) before any pixels are touched.
5. The **cache key** (SHA-256 of pipeline version, image ID, and canonical transformation) is looked up. A `COMPLETED` variant answers `200`; one still `PROCESSING` answers `202` with a `Location`.
6. Otherwise a slot is taken from the concurrency limiter (`503 TRANSFORM_BUSY` with `Retry-After` if none frees up), and the request **claims** the work atomically: it creates the variant (`PROCESSING`), or takes over a `FAILED` one or one abandoned for over 5 minutes. A cap of 50 variants per image applies to new ones.
7. The original is read from storage and the **engine** runs one Sharp pass: auto-orient, crop, flips, rotation, resize, color filters, watermark, encode. Metadata is dropped.
8. The result is stored under `users/{userId}/variants/{variantId}.{ext}` and the variant becomes `COMPLETED` (`201`). A processing error leaves it `FAILED` (`422`); a storage error leaves it `FAILED` (`500`). The next identical request retries.
9. If the variant was deleted while it was being produced, the new output is removed and the request answers `404`.

A short-lived Redis lock for duplicate requests is replaced here by the unique cache key and the atomic claim; Redis arrives in Stage 8.

### Authentication (D-012, D-013)

- **Register and login** return the public user profile plus an access JWT (HS256, 15 minutes, claims `sub` and `role`) and an opaque refresh token (7 days). Registration always creates a `USER`.
- **Refresh tokens** are random 256-bit values; only their SHA-256 hash is stored. Each login starts a *family*; every refresh revokes the presented token and issues a new one in the same family.
- **Reuse detection:** presenting a revoked token (a replay) revokes the whole family. Of two concurrent uses of one token, a conditional update lets one win and the other revokes the family.
- **Logout** revokes the family that owns the presented refresh token. It is idempotent and needs no access token.
- **Passwords** are hashed with Argon2id (19 MiB, 2 iterations, 1 lane). Login for an unknown email verifies against a dummy hash, so it takes comparable time and returns the same error as a wrong password.
- **Guards:** `JwtAuthGuard` is global and protects every route unless marked `@Public()`; `RolesGuard` then enforces `@Roles()`. The role comes from the access token claim (D-058).
- **Admins** exist only through the seed script, which reads `ADMIN_EMAIL` and `ADMIN_PASSWORD` from the environment.

## 3. Data model (Prisma, draft)

All IDs are cuid (D-025).

| Model | Key fields |
|---|---|
| **User** | id, email (unique, stored lowercase), passwordHash, role (`USER` / `ADMIN`), createdAt, updatedAt |
| **RefreshToken** | id, userId, tokenHash, familyId, expiresAt, revokedAt, createdAt |
| **Image** | id, ownerId, originalFilename, storageKey, mimeType, sizeBytes, width, height, checksum (SHA-256), createdAt, deletedAt |
| **ImageVariant** | id, imageId, cacheKey (unique), operations (JSON), storageKey (unique), mimeType, sizeBytes, width, height (output fields empty until `COMPLETED`), status (`PENDING` / `PROCESSING` / `COMPLETED` / `FAILED`), error, createdAt, completedAt |

Notes:
- `deletedAt` implements soft delete (D-028). Variants of a soft-deleted image are treated as deleted and removed by the cleanup job.
- Admin actions are audited as structured log events, not in a table (D-083).
- All timestamps are `timestamptz(3)` (D-048). Deleting a `User` cascades to their `RefreshToken`s but is blocked while they own `Image`s; deleting an `Image` cascades to its `ImageVariant`s (D-046).
- The schema lives in `prisma/schema.prisma`; the generated client is not committed (D-045).

## 4. API surface (draft, versioned prefix `/api/v1`, final naming to be confirmed)

### Auth
- `POST /auth/register`
- `POST /auth/login`
- `POST /auth/refresh`
- `POST /auth/logout`
- `GET /auth/me` (requires a valid access token)

All other routes require an access token unless explicitly public. Health probes are public.

### Images (owner-scoped)
- `POST /images`: multipart upload, field `file` (implemented)
- `GET /images`: your images, newest first, cursor-paginated (`limit`, `cursor`; returns `{ items, nextCursor }`)
- `GET /images/:id`: metadata
- `GET /images/:id/file`: the original, streamed; `?download=true` for an attachment; ETag and 304 support
- `DELETE /images/:id`: soft delete (204, then 404)

Another user's, unknown, and deleted images all answer `404 IMAGE_NOT_FOUND` (D-080).

### Transformations (owner-scoped)
- `POST /images/:id/transform`: `201` new variant, `200` existing, `202` still running (poll the variant)
- `GET /images/:id/variants`: cursor-paginated, newest first
- `GET /variants/:variantId`: status, the canonical transformation, and the result
- `GET /variants/:variantId/file`: the result; ETag and `304`; `?download=true`; `409` until completed
- `DELETE /variants/:variantId`: hard delete of the record and its file (`204`, then `404`)

### Admin (role `ADMIN`, D-031)
- `GET /admin/images`: all images, filters `ownerId` and `includeDeleted`
- `GET /admin/images/:id`: any image, including deleted ones; adds `ownerId` and `deletedAt`
- `GET /admin/images/:id/file`: the original; `?download=true` for an attachment
- `DELETE /admin/images/:id`: soft delete

Every successful admin action is written to the log as an `audit` event (D-083).

### Operations
- `GET /health/live`: liveness. `GET /health/ready`: readiness, checks PostgreSQL (Redis and storage join later). Both are unversioned and outside the `/api` prefix (D-038, D-049).

## 5. Cross-cutting concerns

| Concern | Approach |
|---|---|
| **Validation** | Zod everywhere through Nest 12 Standard Schema support (D-034) |
| **Rate limiting** | `@nestjs/throttler` on Redis; per-user and per-IP; stricter on transformation routes (D-015) |
| **Caching** | Derived images in R2 by deterministic key; Redis lookup and locks; HTTP cache headers (D-016) |
| **Errors** | RFC 9457 Problem Details through one global exception filter (D-039) |
| **Logging** | `nestjs-pino`, correlation IDs, health checks via Terminus (D-023) |
| **Docs** | Swagger/OpenAPI (D-022) |
| **Testing** | Vitest, unit plus e2e; Testcontainers PostgreSQL for e2e and database tests (D-035, D-050) |
| **Local dev and CI** | Docker Compose (PostgreSQL, Redis, SeaweedFS); GitHub Actions (D-021) |
| **Security** | Argon2id, hashed refresh tokens, content-based upload validation, pixel ceiling, owner-scoped queries, admin routes isolated |
