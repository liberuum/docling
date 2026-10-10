# docling-serve

A local document-conversion service over [`docling.rs`](https://github.com/docling-project/docling.rs), used by the Knowledge Vault's `subgraphs/convert` proxy.

Anything the vault can read goes in; markdown plus docling chunks come out. It is a **separate process on purpose**: once it has converted a PDF the binding keeps hundreds of megabytes of ONNX weights resident, and the Switchboard should not carry that.

```
knowledge-vault app ─▶ Switchboard ─▶ subgraphs/convert ─▶ this service
```

## Run it

```bash
bun install                      # pulls the docling.rs binding (optionalDependency)
node scripts/docling-serve/server.ts
# vault-convert listening on http://127.0.0.1:5007 (node v26.8.1)
```

Runs on **Node and Bun** — the vault is deployed with Node, so the service uses `node:http` and `node:child_process`, both of which Bun implements too.

| Variable               | Default     | Meaning                            |
| ---------------------- | ----------- | ---------------------------------- |
| `CONVERT_SERVICE_PORT` | `5007`      | Listen port (`PORT` also honoured) |
| `CONVERT_SERVICE_HOST` | `127.0.0.1` | Listen host                        |
| `CONVERT_MAX_BYTES`    | `268435456` | Request body cap (256 MB)          |
| `DOCLING_RS_HOME`      | process CWD | Where `.models` lives              |
| `CONVERT_DISABLE_BINDING` | unset | `1` runs as if the binding were missing |
| `DOCLING_DOWNLOAD_SCRIPT_URL` | master | the model download script (pin a tag) |

Point the vault at it with `CONVERT_SERVICE_URL=http://127.0.0.1:5007` (see `powerhouse.manifest.json`).

## Endpoints

### `GET /health`

Two independent states, because they fail differently:

```jsonc
{
  "ok": true,
  "backend": "docling.rs",
  "runtime": "node v26.8.1",
  "ready": true,
  "missing": [], // models present?
  "modelsDir": "/var/lib/vault-models",
  "modelsLoaded": false, // a model worker alive (its models warm)?
  "formats": [
    /* 29 format ids */
  ],
  // How many conversions run at once, per lane — a client sends no more than these.
  "slots": { "models": 1, "other": 2, "busyModels": 0, "busyOther": 0 },
  // The extensions that go to the `models` lane; everything else is `other`.
  "modelExtensions": ["pdf", "png", "jpg", "jpeg", "tif", "tiff", "bmp", "webp", "gif"],
}
```

`ready: false` means the models have not been fetched — declarative formats still convert, `pdf`/`image` return `415`. `ok: false` with `503` means the binding itself is missing.

### `POST /convert?filename=<name>[&job=<id>][&ocr=1][&figures=1]`

Raw body is the document; the filename (an extension is enough) selects the parser. `job` (`[\w-]{1,80}`) names the conversion, for `GET /progress/<id>` and `DELETE /convert/<id>`; `figures=1` adds the pictures and display formulas as images; `ocr=1` asks for OCR regardless of the budget.

```bash
curl -s -X POST "http://127.0.0.1:5007/convert?filename=report.pdf" \
  --data-binary @report.pdf -o out.json
```

```jsonc
{
  "markdown": "…",
  "chunks": [
    {
      "text": "…",
      "headings": ["Chapter 1"],
      "contextualized": "…",
      "docItems": ["#/texts/3"],
    },
  ],
  "format": "pdf",
  "inputName": "report.pdf",
  "timings": { "convertMs": 1204, "chunkMs": 986, "totalMs": 2340 },
  "backend": "docling.rs",
  "normalised": null, // "qpdf" | "gs" when a PDF had to be rewritten
  "ocr": null, // "forced" when the text layer was glyph soup and every page was OCR'd; "requested" with ?ocr=1
}
```

See _How a PDF gets read_ below for the OCR fallback ladder; `?ocr=1` asks for OCR regardless of the budget.

| Status | When                                                                                                                                                              |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `400`  | No `filename`, or an empty body                                                                                                                                   |
| `409`  | `CONVERSION_CANCELLED`: the conversion was cancelled (`DELETE /convert/<id>`, or the caller went away); `JOB_EXISTS`: that `job` id is already running        |
| `413`  | Body over `CONVERT_MAX_BYTES`                                                                                                                                     |
| `415`  | A `pdf`/`image` request while the models are missing (`missing[]` in the body), an unreadable document, or a garbled text layer with no OCR model to fall back to |
| `503`  | `CONVERSION_BUSY`: the file's lane is full — answered **before the upload is read**; or the `docling.rs` binding is not installed                               |
| `500`  | Anything else, with the message                                                                                                                                   |

## How a PDF gets read — cheapest rung first, nothing installed

The service detects what the machine has and reports it in `/health` (`capabilities`, `ocrEngine`, `autoOcrBudgetSeconds`); the response says which rung produced the text (`textSource`, `ocr`).

| rung                       | when                                                                                                                                             | needs                                       | cost (measured 2026-09-18)                                                                                                                                                          |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0 docling plain pass       | always first — **this already OCRs image-only pages** (measured: a 2-page scan read at 4.2 s/page, 1.8 % garble)                                 | the binding + models                        | seconds                                                                                                                                                                             |
| 1 pdf.js text layer        | docling's own read returned glyph soup but the text layer is fine (Type 3 fonts under custom encodings)                                                      | nothing — pure npm                          | 0.4 s / 19 pages; headings and paragraphs rebuilt from type size and line gaps (`textlayer.mjs`); no tables or bullets — the response carries `ocrOffer` so the UI can offer rung 2 |
| 2 Tesseract via `ocrmypdf` | docling's own pass came back garbled _and_ pdf.js finds no words either (a scan the built-in OCR misread, or a lying layer no reader can decode) | `ocrmypdf` + `tesseract` on PATH (detected) | ~2.6 s/page single-threaded, parallel across `CONVERT_OCR_JOBS`                                                                                                                     |
| 3 docling's bundled OCR    | same, without Tesseract                                                                                                                          | the models                                  | 8.6 s/page; automatic under `CONVERT_AUTO_OCR_SECONDS` (60), **offered** above it (`needsOcr` in the response, re-request with `?ocr=1`)                                            |
| —                          | none of the above can read it                                                                                                                    | —                                           | `415` with `capabilities` in the body                                                                                                                                               |

The decision is `routing.mjs`, a pure function with its own tests. `?ocr=1` skips the budget. **Conversions run in lanes** (see _Processes, lanes and slots_): a request whose lane is full gets `503 CONVERSION_BUSY` at once, before its upload is read (the client treats it as retry-later). The service is spawned under `nice -n 10` by the subgraph's autostart, and OCR helpers under `nice` too, so the rest of the machine keeps priority.

For a server, `Dockerfile` in this directory bakes every rung into one glibc container; point the Switchboard at it with `CONVERT_SERVICE_URL`.

## The models (~700 MB) are not fetched for you

A fresh clone/boot converts `md`, `html`, `docx`, `csv`, `xlsx`, `pptx`, `epub` and the rest **immediately** — those need no models at all (HTML → markdown measures 1 ms). Only `pdf` and `image` need the download:

```bash
node scripts/docling-serve/fetch-models.mjs
DOCLING_RS_HOME=/var/lib/vault-models node scripts/docling-serve/fetch-models.mjs
```

It prints the upstream script's size and sha256 before running it, fetches with `--no-asr`, then verifies with `checkDependencies()` and exits non-zero if anything is still missing. Re-running is safe.

Deliberately **not** done at `postinstall` and **not** at start-up: it would make boot network-bound, and loading the models costs ~1.36 GB resident under Node (~2.78 GB under Bun).

### `GET /progress/<id>`

`{ phase, pages, pagesDone, elapsedMs }` while a conversion runs and for a minute after. Phases: `starting`, `reading`, `structuring`, `text-layer`, `ocr`, `figures`, `done`, `failed`, `cancelled`. A model conversion is one pass that reports nothing until it is done, so `reading` has `pages` (from pdf.js) but `pagesDone: 0` — show the phase and the time, not a share.

### `DELETE /convert/<id>`

Stops a running conversion: the worker converting it is ended (with the helpers it started — ocrmypdf, tesseract, gs, qpdf), its slot is free at once, and the open `POST` answers `409 CONVERSION_CANCELLED`. `200 {"cancelled": true}`, or `404 {"cancelled": false}` when nothing by that id is running. A caller that disconnects cancels its own conversion the same way.

## Processes, lanes and slots

The started process is a **coordinator**: HTTP, the slots, the progress table, the upload on disk. Each conversion runs in a **worker** — a child process of the same file holding its own warm pipeline — so a conversion can be stopped for real (docling.rs has no abort, a process can be ended) and a document that crashes or exhausts memory takes down its worker, not the service.

Two lanes, so a quick file never waits behind a long PDF:

| Variable                  | Default | What                                                                                                         |
| ------------------------- | ------- | ------------------------------------------------------------------------------------------------------------ |
| `CONVERT_MODEL_SLOTS`     | 1       | conversions that need the models (PDF, image) at once; with more than one, `DOCLING_RS_PDF_THREADS` is split between them |
| `CONVERT_OTHER_SLOTS`     | 2       | everything else (Office, HTML, Markdown, …) at once, alongside                                              |
| `CONVERT_IDLE_RELEASE_MS` | 0       | stop a worker idle this long, giving its memory (warm models among it) back; `0` = never                     |

One model conversion at a time is the measured best, not a cautious default: 12 PDFs (144 pages) on one 8-thread budget took 78.7 s one at a time and 84.6 / 75.2 / 85.9 s two / three / four at once — each file 2–2.5× slower and 0.5–0.9 GB more at peak. A conversion already spreads its pages over every thread it is given.

## Notes that come from measurement

- **The warm `Pipeline` is for `pdf` and `image` only** — its typings say so. Declarative formats go through the per-call functions and need no models. Routing a `.docx` through the pipeline would be wrong, not just wasteful.
- **One worker serialises its PDF conversions.** The binding queues overlapping calls on one `Pipeline` (the models are mutable sessions); more at once means more workers (`CONVERT_MODEL_SLOTS`), and on one machine's CPU budget that measured no faster (above). Scale out with replicas behind `CONVERT_SERVICE_URL`.
- **A PDF is converted once.** One pass to docling JSON on the warm pipeline; the Markdown is rendered from that JSON (`json_docling`, no models), the chunks come from `chunkDocumentAsync` on it, and the figures are cut from it. It used to be three passes — streamed Markdown, `chunkFileAsync` re-converting the file (a one-shot call, which also reloads every model), then JSON for the figures. Measured: a 48-page paper 75 s → 38 s end to end (the JSON pass 25 s, the render 35 ms, the chunks 159 ms); the Markdown byte-identical to `to: "markdown"` once docling's placeholder comments, which the render escapes, are put back (`docjson.mjs`), and the chunks identical to `chunkFileAsync`'s (1, 1, 1 and 439 chunks on four PDFs). The table disagreement once reported for chunking the JSON came from comparing two separate conversions.
- **The first PDF after a cold start is the slowest.** The warm `Pipeline` needs one conversion to warm up: its first markdown call measured **1 751 ms** against 1 003 ms on the second, and `chunkFileAsync` settles at ~1 550 ms. So a just-started service is not a good benchmark, and a progress indicator should not extrapolate from it.
- **docling.rs 2.x reads PDFs itself** (1.81 retired pdfium): the two fixtures below, which pdfium refused, convert directly now, and a file it cannot parse fails with `not a readable PDF`, which still sends it through the rewrites. The rest of this note is the pdfium-era history that shaped the repair path.
- **Some valid PDFs made pdfium throw `FormatError`** — a 238-page book that `pdfinfo` reads fine and that is not encrypted. Those are rewritten and retried, and **the response says which tool worked** (`"normalised": "qpdf" | "gs"`). Two things learned the hard way, both now covered by committed fixtures in `fixtures/`:
  - **"The tool exited 0" is not the test — "the rewritten file converts" is.** On `fixtures/count_mismatch.pdf` (a page tree declaring more pages than it has), `qpdf --linearize` exits 0 and leaves the file just as refused, while `gs` rebuilds the tree and cures it. The loop now converts after each rewrite and takes the first that works, then answers **`415`, not `500`**, if neither does.
  - The class of failure is wider than `FormatError`: the fixtures throw `PdfiumLibraryInternalError(Unknown)`, the book threw `…(FormatError)`. The trigger matches the whole `PdfiumLibraryInternalError` family, which is why it is not a literal string comparison on `FormatError`.
  - **Caveat:** the original book that motivated this now converts without any rewrite, under Node and Bun alike, so the fixtures — not that book — are what keeps this path honest (design spec §5.1).
- **A docling chunk is not a vault source.** Chunks are tokenizer-shaped; turning them into sections is the vault's job, above this boundary.

## Without the binding

The service also runs with **no `docling.rs` binding installed** — a fresh desktop install, or a container whose binding failed to load — and is still a *working* service, honestly described:

- `GET /health` answers **200** `{ ok: true, backend: "pdfjs", binding: false, ready: false, formats: ["pdf", "md", "markdown", "txt"], … }` (not 503: the caller's vault is not broken, one capability is absent).
- `pdf` converts through the pdf.js text layer (`textSource: "pdfjs"`); `md`/`markdown`/`txt` pass through (`textSource: "text"`). Chunks come from a local heading-based chunker in docling's shape (`text`, `headings`, `docItems: []`, `contextualized`).
- A PDF with no readable text layer answers **415** `code: "NEEDS_CONVERTER"` with `needsOcr` — never an empty source. Any other format answers **415** `code: "BINDING_REQUIRED"`.
- With the binding present, `/health` reports `binding: true` and everything works as before.

With the binding but **without the models**, a text PDF still converts through the same text-layer rung (`textSource: "pdfjs"`); only a scan is refused (`NEEDS_CONVERTER`, remedy: install the PDF models) and other model-backed formats answer `MODELS_REQUIRED`. A text layer too thin to be the document counts as a scan: fewer than three words in all, or — from three pages on — under 10 words per page (a scan with a header). A short one-page PDF with a handful of words is a document.

`CONVERT_DISABLE_BINDING=1` forces this mode on a machine that has the binding (tests, diagnostics). The binding is probed once at first need; install it and restart the service.
