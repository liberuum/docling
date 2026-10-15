import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The binding installed, the models not: the desktop's state right after the
 * binding install. Office formats convert; a text PDF still converts through
 * the text layer (what a fresh install already did — losing it would be a
 * regression the Settings copy contradicts); only a scan waits for the models.
 */
const SERVER = fileURLToPath(new URL("./server.ts", import.meta.url));
const PORT = 5316;
const BASE = `http://127.0.0.1:${PORT}`;
const fixture = (name: string): Buffer =>
  readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)));

let child: ChildProcess | undefined;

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
  const res = await fetch(
    `${BASE}/convert?filename=${encodeURIComponent(filename)}`,
    {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body,
    },
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

beforeAll(async () => {
  child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      CONVERT_SERVICE_PORT: String(PORT),
      CONVERT_SERVICE_HOST: "127.0.0.1",
      DOCLING_RS_HOME: mkdtempSync(join(tmpdir(), "docling-no-models-")),
      CONVERT_HEARTBEAT_MS: "0",
    },
    stdio: "ignore",
  });
  await waitForServer();
}, 40_000);

afterAll(() => {
  child?.kill("SIGTERM");
});

describe("with the binding but without the models", () => {
  it("reports the binding and the missing models honestly", async () => {
    const body = (await (await fetch(`${BASE}/health`)).json()) as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, backend: "docling.rs", binding: true, ready: false });
    expect(body.formats).toEqual(expect.arrayContaining(["pdf", "docx", "md"]));
  });

  it("names the speech model a recording needs, and routes recordings to the model lane", async () => {
    const health = (await (await fetch(`${BASE}/health`)).json()) as Record<string, unknown>;
    expect(health.speech).toBe(false);
    expect(health.modelExtensions).toEqual(expect.arrayContaining(["mp3", "m4a", "mp4"]));
    const { status, body } = await convert("talk.mp3", Buffer.from("ID3"));
    expect(status).toBe(415);
    expect(body).toMatchObject({ code: "SPEECH_MODEL_REQUIRED" });
  });

  it("still reads a text PDF through the text layer", async () => {
    const { status, body } = await convert("text.pdf", fixture("text.pdf"));
    expect(status).toBe(200);
    expect(body).toMatchObject({ textSource: "pdfjs", pages: 1, binding: true });
    expect(String(body.markdown)).toContain("Knowledge Vault test document");
  });

  it("refuses a scan with the models as the remedy", async () => {
    const { status, body } = await convert("scan.pdf", fixture("scan.pdf"));
    expect(status).toBe(415);
    expect(body.code).toBe("NEEDS_CONVERTER");
    expect(String(body.error)).toMatch(/install the PDF models/);
    expect((body.missing as string[]).some((m) => /layout/.test(m))).toBe(true); // checkDependencies names files
  });

  it("refuses a mostly blank PDF the same way", async () => {
    const { status, body } = await convert("sparse.pdf", fixture("sparse.pdf"));
    expect(status).toBe(415);
    expect(body.code).toBe("NEEDS_CONVERTER");
  });

  it("converts Markdown through the binding", async () => {
    const { status, body } = await convert("notes.md", "# Title\n\nBody.\n");
    expect(status).toBe(200);
    expect(body.textSource).toBe("docling");
  });
});
