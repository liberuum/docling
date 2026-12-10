import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The service without the native binding — a fresh desktop install, or a
 * container whose binding failed to load. It must still be a *working*
 * service: text PDFs through the pdf.js text layer, Markdown and plain text
 * passed through, everything else refused with the remedy named.
 *
 * `CONVERT_DISABLE_BINDING=1` forces the mode on a machine that has the
 * binding, so the path stays under test. Spawned like the heartbeat test:
 * `server.ts` listens on import.
 */
const SERVER = fileURLToPath(new URL("./server.ts", import.meta.url));
const PORT = 5315;
const BASE = `http://127.0.0.1:${PORT}`;
const fixture = (name: string): Buffer =>
  readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)));

let child: ChildProcess | undefined;

/** Any HTTP answer: in the state under test a *failing* health must still reach the assertions. */
async function waitForServer(timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(1_000) });
      return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("server did not start");
}

async function convert(
  filename: string,
  body: Buffer | string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  // The service frees a conversion's slot just after it answers, so a request
  // sent the moment the last one returned can meet 503 CONVERSION_BUSY. On a
  // two-core CI runner that happened between two of these tests. Busy is the
  // one answer worth asking again for; anything else is the test's result.
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(
      `${BASE}/convert?filename=${encodeURIComponent(filename)}`,
      {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body,
      },
    );
    const answer = (await res.json()) as Record<string, unknown>;
    if (res.status === 503 && answer.code === "CONVERSION_BUSY" && attempt < 30) {
      await new Promise((done) => setTimeout(done, 100));
      continue;
    }
    return { status: res.status, body: answer };
  }
}

beforeAll(async () => {
  child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      CONVERT_SERVICE_PORT: String(PORT),
      CONVERT_SERVICE_HOST: "127.0.0.1",
      CONVERT_DISABLE_BINDING: "1",
      CONVERT_HEARTBEAT_MS: "0",
    },
    stdio: "ignore",
  });
  await waitForServer();
}, 40_000);

afterAll(() => {
  child?.kill("SIGTERM");
});

describe("without the docling.rs binding", () => {
  it("reports a working service that reads text PDFs, Markdown and plain text", async () => {
    const res = await fetch(`${BASE}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      ok: true,
      backend: "pdfjs",
      binding: false,
      ready: false,
    });
    expect(body.formats).toEqual(
      expect.arrayContaining(["pdf", "md", "markdown", "txt"]),
    );
    expect(body.formats).not.toContain("docx");
  });

  it("passes Markdown through and chunks it by heading", async () => {
    const md =
      "# Title\n\nIntro paragraph.\n\n## Part one\n\nBody of part one.\n\n## Part two\n\nBody of part two.\n";
    const { status, body } = await convert("notes.md", md);
    expect(status).toBe(200);
    expect(body.markdown).toBe(md);
    expect(body.textSource).toBe("text");
    const chunks = body.chunks as { text: string; headings?: string[] }[];
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.some((c) => (c.headings ?? []).includes("Part one"))).toBe(
      true,
    );
    expect(chunks.every((c) => c.text.trim().length > 0)).toBe(true);
  });

  it("passes plain text through as one chunk", async () => {
    const { status, body } = await convert(
      "notes.txt",
      "Just a note.\n\nSecond paragraph.\n",
    );
    expect(status).toBe(200);
    expect(body.markdown).toBe("Just a note.\n\nSecond paragraph.\n");
    expect(body.textSource).toBe("text");
    expect((body.chunks as unknown[]).length).toBe(1);
  });

  it("reads a PDF's text layer and says so", async () => {
    const { status, body } = await convert("text.pdf", fixture("text.pdf"));
    expect(status).toBe(200);
    expect(body.textSource).toBe("pdfjs");
    expect(body.pages).toBe(1);
    expect(String(body.markdown)).toContain("Knowledge Vault test document");
    expect((body.chunks as unknown[]).length).toBeGreaterThanOrEqual(1);
  });

  it("refuses a PDF without a text layer with the remedy — never an empty source", async () => {
    const { status, body } = await convert("scan.pdf", fixture("scan.pdf"));
    expect(status).toBe(415);
    expect(body.code).toBe("NEEDS_CONVERTER");
    expect(String(body.error)).toMatch(/converter/i);
  });

  it("still converts a short one-page PDF — five words are a document, not a scan", async () => {
    const { status, body } = await convert("short.pdf", fixture("short.pdf"));
    expect(status).toBe(200);
    expect(body.textSource).toBe("pdfjs");
    expect(String(body.markdown)).toContain("Certificate of completion");
  });

  it("refuses a text layer too thin to be the document — a scan with a header", async () => {
    const { status, body } = await convert("sparse.pdf", fixture("sparse.pdf"));
    expect(status).toBe(415);
    expect(body.code).toBe("NEEDS_CONVERTER");
    expect(String(body.error)).toMatch(/too thin/);
    expect(body.pages).toBe(5);
  });

  it("names the binding for formats it cannot read without it", async () => {
    const { status, body } = await convert(
      "report.docx",
      Buffer.from("PK\u0003\u0004 not really a docx"),
    );
    expect(status).toBe(415);
    expect(body.code).toBe("BINDING_REQUIRED");
  });
});
