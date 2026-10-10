# docling-service

An HTTP document-conversion service over `docling.rs`. **Not** a Powerhouse
reactor package: no document models, editors, processors or subgraphs. The
Knowledge Vault reaches it by URL only (`CONVERT_SERVICE_URL`), through its own
`convert` subgraph.

## Two constraints that decide the shape of everything here

**The base image must be `node:24-trixie-slim`, not `-slim`/bookworm.**
`docling.rs` >= 1.58 is linked against GCC 14's libstdc++ and needs
`_M_replace_cold`, which first appears in `libstdc++.so.6.0.33`. Bookworm ships
`6.0.30`. A bookworm build **succeeds**, then fails at run time with
`undefined symbol: _ZNSt7__cxx11...` — and the only outward sign is
`GET /health` returning `{"ok": false}`. Verify a base change by running the
container and reading `/health`, never by a green build.

**A conversion holds one HTTP connection for its whole duration.** There is no
job-and-poll API: `POST /convert` returns the result, and `GET /progress/:job`
only reports on a conversion already in flight. A big PDF therefore keeps the
socket open for minutes, which every common proxy default kills at 60–100 s. The
service writes a space every `CONVERT_HEARTBEAT_MS` so proxies see traffic; the
cost is that the first heartbeat fixes the status at `200`, so later errors carry
`deferredStatus` in the body instead. Anything that changes when the response
starts must keep that contract — and note `sendJson` is the single choke point
where it is enforced, which is why every error path already works with it.

**It cannot live in the Switchboard image at all.** `docling.rs` publishes
`linux-x64-gnu`, `linux-arm64-gnu` and `win32-x64-msvc` — no musl build — and
the Switchboard image is alpine. That is why this repository exists.

## Sizing, measured

A document is converted **once** (to docling JSON; the Markdown, chunks and
figures are derived from it). A 244-page, 40.7 MB report takes **160–174 s** on
8 threads and peaks at **3.8 GB** resident across the coordinator and its
worker (docling.rs 2.13, `DOCLING_RS_NO_ARENA=1`). The three-pass service it
replaced peaked at **9.6 GB** and took **334 s** on a 238-page book — do not
quote those any more. An idle warm worker holds ~1.2–3.5 GB until
`CONVERT_IDLE_RELEASE_MS` stops it; each extra `CONVERT_MODEL_SLOTS` adds one.
Leave ~6 GB per model slot; under that an OOM presents as a dropped connection
(the worker exits; the request answers `500 WORKER_EXITED`).

## Layout

```
src/server.ts        the service: GET /health, GET /progress/:id, POST /convert,
                     DELETE /convert/:id — a coordinator that runs each conversion
                     in a worker process (this same file, CONVERT_ROLE=worker)
src/fetch-models.mjs one-off ~750 MB model download into DOCLING_RS_HOME
src/*.mjs            pure modules — figures, tables, textlayer, routing, quality,
                     docjson (the JSON → Markdown render's placeholder fix)
src/fixtures/        PDFs that keep the repair path honest (docling.rs 2.x reads
                     both directly; they guard the path for files it refuses)
Dockerfile           single `docling` target, what CI builds
```

`src/server.ts` resolves `PACKAGE_ROOT` as `..` from its own file. If files move
between directory depths, that constant and the same one in `fetch-models.mjs`
must move with them — it is the default for `DOCLING_RS_HOME`.

## Checks

```bash
bun install
bun run test    # 96 tests; the models are never needed, the binding only by a few
bun run tsc
bun run lint
```

The tests deliberately cover only the pure modules, so they run anywhere —
including macOS, where `docling.rs` has no build at all. Anything touching the
binding has to be verified in the container.

## Models

`md`, `html`, `docx`, `csv`, `xlsx`, `pptx`, `epub` and the rest convert with no
models. Only `pdf` and `image` need the ~700 MB download, which is **not** done
at build or boot — it would make the image or start-up network-bound. `/health`
reports `ready: false` plus a `missing` list until they are present, and that is
a working service, not a broken one.

## Releasing

`.github/workflows/publish-image.yml` builds the `docling` target and pushes to
`cr.vetra.io` (Harbor) and GHCR. It publishes an **image**, not an npm package.
