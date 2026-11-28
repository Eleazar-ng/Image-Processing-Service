# Image Processing Service

A backend service where authenticated users upload images, apply transformations
(resize, crop, rotate, watermark, filters, format conversion, and more), and
retrieve the results. Built with NestJS 12 (Fastify), PostgreSQL, Prisma 7, Sharp,
Redis, BullMQ, and Cloudflare R2.

Design documents live in [`docs/`](./docs):

- [Decision Log](./docs/DECISION_LOG.md): every decision and why
- [Architecture](./docs/ARCHITECTURE.md): components, flows, data model, API surface
- [Roadmap](./docs/ROADMAP.md): the staged delivery plan

## Prerequisites

- **Node.js 26** (see `.nvmrc`; with nvm run `nvm use`)
- **pnpm** (latest)
- **Docker** with Docker Compose (also required to run the e2e tests)

## First-time setup

The repository intentionally has no lockfile or pinned dependency versions yet.
Install current versions once, then commit the generated `pnpm-lock.yaml`:

```bash
# Runtime dependencies
pnpm add @nestjs/common @nestjs/core @nestjs/platform-fastify @nestjs/config \
  @nestjs/swagger @nestjs/terminus fastify @fastify/static nestjs-pino pino \
  pino-http reflect-metadata rxjs "zod@^4.2" "@prisma/client@7" @prisma/adapter-pg \
  @nestjs/jwt @node-rs/argon2 \
  @aws-sdk/client-s3 @fastify/multipart sharp

# Development dependencies
pnpm add -D @nestjs/cli @nestjs/schematics @nestjs/testing "typescript@^6" \
  @types/node vitest @vitest/coverage-v8 unplugin-swc @swc/core eslint @eslint/js \
  typescript-eslint eslint-config-prettier globals prettier husky lint-staged \
  pino-pretty "prisma@7" dotenv tsx @testcontainers/postgresql \
  @commitlint/cli @commitlint/config-conventional testcontainers
```

Notes:

- Install **`prisma@7`** and **`@prisma/client@7`** explicitly. The `latest` tag of
  the `prisma` package may point to a different major version (a Prisma 8
  pre-release at the time of writing) that lacks the commands used here. Keep the
  two on the same major version.
- pnpm 10+ blocks dependency build scripts by default. If `@swc/core`, `prisma`,
  `@prisma/engines`, or `sharp` are reported as ignored, run `pnpm approve-builds` and allow them.
- Zod must be 4.2 or newer so Swagger can convert schemas natively.

Then set up the environment and database:

```bash
cp .env.example .env              # then set JWT_ACCESS_SECRET (see Authentication)
docker compose up -d              # PostgreSQL, Redis, and S3-compatible storage
pnpm db:generate                  # generate the Prisma client (src/generated, git-ignored)
pnpm db:migrate:dev --name init   # FIRST TIME ONLY: creates prisma/migrations/, commit it
pnpm start:dev                    # API on http://localhost:3000
pnpm start:worker:dev             # worker (optional until Stage 7)
```

Check it is alive and ready:

```bash
curl http://localhost:3000/health/live    # process is up
curl http://localhost:3000/health/ready   # database and storage reachable
```

Swagger UI is at <http://localhost:3000/docs> and the OpenAPI document at
<http://localhost:3000/docs-json>.

## Authentication

- Set `JWT_ACCESS_SECRET` in `.env` to a random value of at least 32 characters
  (`openssl rand -base64 48`). The app refuses to start without it.
- Access tokens last 15 minutes and refresh tokens 7 days
  (`ACCESS_TOKEN_TTL_SECONDS`, `REFRESH_TOKEN_TTL_SECONDS`).
- Every route requires `Authorization: Bearer <access token>` unless it is marked
  `@Public()`. Health probes and the auth routes (except `GET /auth/me`) are public.
- Admins cannot be created through the API. Create the first one with the seed
  script, passing credentials through the environment:

```bash
ADMIN_EMAIL=admin@example.com ADMIN_PASSWORD='a-strong-password-12+' pnpm db:seed
```

  Re-running it is safe: an existing admin is left alone and its password is never reset.

Try it:

```bash
curl -s -X POST http://localhost:3000/api/v1/auth/register \
  -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"a-long-password-123"}'
```

## Object storage

Originals are stored in an S3-compatible bucket: Cloudflare R2 in production and a
local SeaweedFS container (from `docker-compose.yml`) in development and tests. The
`STORAGE_*` settings in `.env.example` already point at the local container, which
creates the `images` bucket on first start.

To use Cloudflare R2, create a bucket and an API token, then set
`STORAGE_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com`, `STORAGE_REGION=auto`,
your bucket name, and the token's access key and secret.

Upload an image (replace `$TOKEN` with an access token from login):

```bash
curl -X POST http://localhost:3000/api/v1/images \
  -H "authorization: Bearer $TOKEN" \
  -F "file=@photo.jpg"
```

Accepted: JPEG, PNG, WebP, AVIF, GIF, and TIFF, up to 10 MiB and 50 megapixels. The
file is validated by its real content, not its name or declared type.

### Checking that storage is reachable

```bash
pnpm storage:check                  # settings, network, HTTP, credentials, write/read/delete
pnpm storage:check --create-bucket  # also create the bucket if it is missing
pnpm storage:check --timeout=15000  # allow slower responses (milliseconds per step)
```

The script uses the same `STORAGE_*` settings as the app, stops at the first failing
step, and prints what to try next. It exits with code 1 on failure, so it can also gate
a CI step or a deploy. Without the project installed, a quick manual check is:

```bash
docker compose ps storage                 # is the container up?
docker compose logs --tail 50 storage     # why not?
nc -zv localhost 8333                     # is the port open?
curl -i http://localhost:8333             # any HTTP answer (even 403) means it is reachable
```

### Browsing, downloading, and deleting

```bash
# Your images, newest first (20 per page; follow nextCursor for more)
curl -H "authorization: Bearer $TOKEN" "http://localhost:3000/api/v1/images?limit=20"
curl -H "authorization: Bearer $TOKEN" "http://localhost:3000/api/v1/images?cursor=<nextCursor>"

# Metadata, the original file inline, or as a download
curl -H "authorization: Bearer $TOKEN" http://localhost:3000/api/v1/images/<id>
curl -H "authorization: Bearer $TOKEN" http://localhost:3000/api/v1/images/<id>/file -o photo
curl -OJ -H "authorization: Bearer $TOKEN" "http://localhost:3000/api/v1/images/<id>/file?download=true"

# Delete (soft delete; 204, then 404)
curl -X DELETE -H "authorization: Bearer $TOKEN" http://localhost:3000/api/v1/images/<id>
```

Another user's image answers 404, exactly like an unknown ID. Admins (see
Authentication) can use the same operations on every user's images under
`/api/v1/admin/images`, with `?ownerId=` and `?includeDeleted=true` filters on the
list. Each successful admin action is written to the log as an `audit` event.

### Transforming images

A transformation produces a *variant*: a new file derived from your original, which
stays untouched. Send the operations you want; they always run in a fixed order
(crop, rotate, flip, mirror, resize, grayscale or sepia, blur, sharpen, watermark),
whatever order you list them in, and each can appear once.

```bash
# Resize to 300 px wide, convert to WebP at quality 80
curl -X POST http://localhost:3000/api/v1/images/<id>/transform \
  -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"operations":[{"type":"resize","width":300}],"output":{"format":"webp","quality":80}}'

# Crop, rotate, grayscale, and add a watermark
curl -X POST http://localhost:3000/api/v1/images/<id>/transform \
  -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"operations":[
        {"type":"crop","left":0,"top":0,"width":800,"height":600},
        {"type":"rotate","degrees":90},
        {"type":"grayscale"},
        {"type":"watermark","text":"© me","position":"southeast"}]}'

# The result, a list of an image's variants, and deleting one
curl -H "authorization: Bearer $TOKEN" http://localhost:3000/api/v1/variants/<variantId>
curl -H "authorization: Bearer $TOKEN" http://localhost:3000/api/v1/variants/<variantId>/file -o result
curl -H "authorization: Bearer $TOKEN" "http://localhost:3000/api/v1/images/<id>/variants?limit=20"
curl -X DELETE -H "authorization: Bearer $TOKEN" http://localhost:3000/api/v1/variants/<variantId>
```

| Operation   | Options                                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------- |
| `crop`      | `left`, `top`, `width`, `height` (inside the displayed image)                                      |
| `rotate`    | `degrees` (clockwise; other than multiples of 90 fills the corners with `background`)             |
| `flip`      | none (top to bottom)                                                                               |
| `mirror`    | none (left to right)                                                                               |
| `resize`    | `width`, `height`, `fit` (`inside` default, `outside`, `cover`, `contain`, `fill`), `position`, `withoutEnlargement` |
| `grayscale` | none (cannot be combined with `sepia`)                                                             |
| `sepia`     | none                                                                                               |
| `blur`      | `sigma` (0.3 to 50, default 2)                                                                     |
| `sharpen`   | `sigma` (0.3 to 10, default 1)                                                                     |
| `watermark` | `text` (up to 100 characters), `position`, `size` (% of width), `opacity`, `color`                 |

`output` takes `format` (`jpeg`, `png`, `webp`, `avif`, `gif`, `tiff`; the original's
format by default), `quality` (JPEG, WebP, AVIF, TIFF) or `compressionLevel` (PNG).
`background` (`#rrggbb`) fills transparency when converting to JPEG.

- **Answers:** `201` new variant, `200` an identical one already exists, `202` an
  identical request is still running (poll `GET /variants/<id>`). A repeat request
  never reprocesses.
- **Limits:** at most 8000 px per side and 50 megapixels in the result; 50 variants
  per image; `503` with `Retry-After` when the server is busy.
- **Errors:** `400 INVALID_TRANSFORMATION`, `422 CROP_OUT_OF_BOUNDS`,
  `422 OUTPUT_TOO_LARGE`, `422 TRANSFORMATION_FAILED`, `422 VARIANT_LIMIT_REACHED`,
  `409 VARIANT_NOT_READY`, `404 VARIANT_NOT_FOUND`.

## Database workflow

The Prisma client is generated code and is not committed. Run `pnpm db:generate`
after installing dependencies and after every change to `prisma/schema.prisma`
(CI and the Dockerfile do this automatically). After changing the schema:

```bash
pnpm db:migrate:dev --name describe_the_change   # creates and applies a migration
pnpm db:generate
```

Commit the generated files in `prisma/migrations/`. Prisma's configuration is in
`prisma.config.ts`; if your installed Prisma release scaffolds it differently
(`pnpm prisma init` shows the current shape), follow that.

## Scripts

| Script                                       | Purpose                                      |
| -------------------------------------------- | -------------------------------------------- |
| `pnpm start:dev`                             | API with watch mode                          |
| `pnpm start:worker:dev`                      | Worker with watch mode                       |
| `pnpm build`                                 | Compile to `dist/` (run `db:generate` first) |
| `pnpm start:prod` / `pnpm start:worker:prod` | Run compiled API / worker                    |
| `pnpm lint` / `pnpm format:check`            | Lint and formatting checks                   |
| `pnpm typecheck`                             | TypeScript type check                        |
| `pnpm test` / `pnpm test:cov`                | Unit tests (with coverage)                   |
| `pnpm test:e2e`                              | End-to-end and database tests (needs Docker) |
| `pnpm db:generate`                           | Generate the Prisma client                   |
| `pnpm db:migrate:dev`                        | Create and apply a migration (development)   |
| `pnpm db:migrate:deploy`                     | Apply committed migrations                   |
| `pnpm db:migrate:status`                     | Show migration status                        |
| `pnpm db:seed`                               | Run the seed runner                          |
| `pnpm storage:check`                         | Check that object storage is reachable       |

## Project structure

```
prisma/
  schema.prisma        Database schema
  migrations/          Committed SQL migrations
  seed.ts              Seed runner
  seeders/             Individual seeders (admin user)
prisma.config.ts       Prisma configuration (connection URL, migrations, seed)
src/
  main.ts              API entry point
  worker.ts            Worker entry point
  app.module.ts        API root module
  worker.module.ts     Worker root module
  app.setup.ts         Shared app configuration (prefix, versioning, pipes, Swagger)
  config/              Zod-validated environment configuration
  common/              Logging, error handling, Swagger setup
  health/              Liveness and readiness endpoints
  storage/             S3-compatible storage service (R2 and emulators)
  images/              Upload, listing, retrieval, delete, and admin routes
  audit/               Audit events for admin actions
  transformations/     Operation schemas, normalization, planner, Sharp engine, variants
  auth/                Registration, login, tokens, guards, decorators
  users/               User lookup and creation
  prisma/              PrismaService and PrismaModule
  generated/prisma/    Generated Prisma client (git-ignored)
scripts/
  check-storage.ts     Storage reachability check (pnpm storage:check)
test/
  support/             Testcontainers global setup, database, storage, and multipart helpers
  *.e2e-spec.ts        End-to-end and database tests
docs/                  Decision log, architecture, roadmap
```

## Endpoints (Stage 6)

| Method | Path                    | Auth   | Description                                      |
| ------ | ----------------------- | ------ | ------------------------------------------------ |
| GET    | `/health/live`          | Public | Liveness probe (unversioned)                     |
| GET    | `/health/ready`         | Public | Readiness probe: database and storage            |
| POST   | `/api/v1/auth/register` | Public | Create an account and sign in                    |
| POST   | `/api/v1/auth/login`    | Public | Sign in                                          |
| POST   | `/api/v1/auth/refresh`  | Public | Rotate the refresh token, get a new access token |
| POST   | `/api/v1/auth/logout`   | Public | End the session that owns a refresh token        |
| GET    | `/api/v1/auth/me`       | Bearer | The signed-in user                               |
| POST   | `/api/v1/images`        | Bearer | Upload an image (multipart, field `file`)        |
| GET    | `/api/v1/images`        | Bearer | List your images (cursor-paginated)              |
| GET    | `/api/v1/images/:id`    | Bearer | Metadata of one of your images                   |
| GET    | `/api/v1/images/:id/file` | Bearer | The original (`?download=true` for attachment) |
| DELETE | `/api/v1/images/:id`    | Bearer | Delete one of your images (soft delete)          |
| POST   | `/api/v1/images/:id/transform` | Bearer | Transform an image (201, 200, or 202)     |
| GET    | `/api/v1/images/:id/variants` | Bearer | List an image's variants (cursor-paginated) |
| GET    | `/api/v1/variants/:id`  | Bearer | A variant: status, transformation, result        |
| GET    | `/api/v1/variants/:id/file` | Bearer | The result (`?download=true` for attachment)  |
| DELETE | `/api/v1/variants/:id`  | Bearer | Delete a variant and its file                    |
| GET    | `/api/v1/admin/images`  | Admin  | List all images (`ownerId`, `includeDeleted`)    |
| GET    | `/api/v1/admin/images/:id` | Admin | Any image, including deleted ones              |
| GET    | `/api/v1/admin/images/:id/file` | Admin | Any original (`?download=true` supported) |
| DELETE | `/api/v1/admin/images/:id` | Admin | Delete any image (soft delete)                |

Errors use RFC 9457 `application/problem+json` with a stable `errorCode`.

## Notes

- Text watermarks are drawn with system fonts. The Docker image installs DejaVu; on a
  machine without any fonts, text may not render (the watermark tests will say so).
- `TRANSFORM_CONCURRENCY` (default: CPU count) and `TRANSFORM_WAIT_MS` (default 10000)
  limit how many transformations run at once and how long a request waits for a slot.
- Compose and the e2e tests use the `chrislusf/seaweedfs:latest` image; pin a tested
  version once you have one.
- Commits must follow Conventional Commits (enforced by commitlint through a Husky hook).
- Set `SWAGGER_ENABLED=false` in production environments.
- Docker: `docker build -t image-service .` builds one image that runs the API
  (default) or the worker (`node dist/worker.js`).
