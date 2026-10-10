import { spawn, type ChildProcess } from "node:child_process";
import { request } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Slots and cancellation, against a real server: one slot per lane, the binding
 * disabled so Markdown converts in milliseconds and a PDF goes through pdf.js.
 * A slot is taken before the upload is read, so an upload sent slowly holds it
 * for as long as the test wants — no models needed to keep a lane busy.
 */
const SERVER = fileURLToPath(new URL("./server.ts", import.meta.url));
const TEXT_PDF = fileURLToPath(new URL("./fixtures/text.pdf", import.meta.url));
const PORT = 5317;
const BASE = `http://127.0.0.1:${PORT}`;

let child: ChildProcess | undefined;

async function waitForHealth(timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(1_000) })).ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("server did not become healthy");
}

/** An upload whose body arrives when the test says so: it holds its slot until then. */
function slowUpload(filename: string, job: string) {
  let settle!: (value: { status: number; body: Record<string, unknown> }) => void;
  let fail!: (error: Error) => void;
  const answer = new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  const req = request(
    `${BASE}/convert?filename=${encodeURIComponent(filename)}&job=${job}`,
    { method: "POST", headers: { "content-type": "application/octet-stream", "transfer-encoding": "chunked" } },
    (res) => {
      let text = "";
      res.on("data", (d: Buffer) => (text += d.toString()));
      res.on("end", () => settle({ status: res.statusCode ?? 0, body: JSON.parse(text.trim() || "{}") as Record<string, unknown> }));
    },
  );
  req.on("error", (error) => fail(error));
  req.write("# Held\n\n"); // the request is under way: the slot is taken
  return {
    answer,
    end: (s = "") => void req.end(s),
    abort: () => void req.destroy(),
  };
}

const convert = async (filename: string, body: Buffer | string) => {
  const res = await fetch(`${BASE}/convert?filename=${encodeURIComponent(filename)}`, { method: "POST", body });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};
const health = async () => (await (await fetch(`${BASE}/health`)).json()) as Record<string, unknown>;
const until = async (check: () => Promise<boolean>, ms = 5_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("condition not met in time");
};

beforeAll(async () => {
  child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      CONVERT_SERVICE_PORT: String(PORT),
      CONVERT_SERVICE_HOST: "127.0.0.1",
      CONVERT_DISABLE_BINDING: "1",
      CONVERT_HEARTBEAT_MS: "0",
      CONVERT_MODEL_SLOTS: "1",
      CONVERT_OTHER_SLOTS: "1",
    },
    stdio: "ignore",
  });
  await waitForHealth();
}, 40_000);

afterAll(() => {
  child?.kill("SIGTERM");
});

describe("slots", () => {
  it("reports its slots and which files use the models", async () => {
    expect(await health()).toMatchObject({
      slots: { models: 1, other: 1, busyModels: 0, busyOther: 0 },
      modelExtensions: ["pdf"],
    });
  });

  it("turns a second file away at once while its lane is full — before reading its upload", async () => {
    const held = slowUpload("held.md", "held-1");
    await until(async () => (await health()).slots !== undefined && ((await health()).slots as { busyOther: number }).busyOther === 1);
    const started = Date.now();
    const second = await convert("second.md", "# Second\n");
    expect(second.status).toBe(503);
    expect(second.body).toMatchObject({ code: "CONVERSION_BUSY", busyWith: "held.md" });
    expect(Date.now() - started).toBeLessThan(2_000);
    held.end("Body.\n");
    const first = await held.answer;
    expect(first.status).toBe(200);
    expect(String(first.body.markdown)).toContain("# Held");
  });

  it("keeps the lanes apart: a PDF converts while a Markdown file holds the other lane", async () => {
    const held = slowUpload("held.md", "held-2");
    await until(async () => ((await health()).slots as { busyOther: number }).busyOther === 1);
    const pdf = await convert("text.pdf", readFileSync(TEXT_PDF));
    expect(pdf.status).toBe(200);
    expect(pdf.body.textSource).toBe("pdfjs");
    held.end();
    expect((await held.answer).status).toBe(200);
  });
});

describe("cancellation", () => {
  it("cancels a running job by id: it answers 409 CONVERSION_CANCELLED and its slot is free again", async () => {
    const held = slowUpload("cancel-me.md", "cancel-1");
    await until(async () => ((await health()).slots as { busyOther: number }).busyOther === 1);
    const del = await fetch(`${BASE}/convert/cancel-1`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ cancelled: true });
    held.end("never converted\n");
    const answer = await held.answer;
    expect(answer.status).toBe(409);
    expect(answer.body).toMatchObject({ code: "CONVERSION_CANCELLED" });
    await until(async () => ((await health()).slots as { busyOther: number }).busyOther === 0);
    expect((await convert("after.md", "# After\n")).status).toBe(200);
  });

  it("says when there is nothing to cancel, and refuses a malformed id", async () => {
    const missing = await fetch(`${BASE}/convert/no-such-job`, { method: "DELETE" });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ cancelled: false });
    const bad = await fetch(`${BASE}/convert/${encodeURIComponent("a b/c")}`, { method: "DELETE" });
    expect(bad.status).toBe(400);
  });

  it("frees the slot when the caller goes away mid-upload", async () => {
    const held = slowUpload("gone.md", "gone-1");
    held.answer.catch(() => {}); // the socket is destroyed on purpose
    await until(async () => ((await health()).slots as { busyOther: number }).busyOther === 1);
    held.abort();
    await until(async () => ((await health()).slots as { busyOther: number }).busyOther === 0);
    expect((await convert("next.md", "# Next\n")).status).toBe(200);
  });

  it("refuses a job whose cancel arrived before it did — a proxy that buffers uploads can deliver the DELETE first", async () => {
    const early = await fetch(`${BASE}/convert/early-1`, { method: "DELETE" });
    expect(early.status).toBe(404); // nothing running by that id yet
    const late = await fetch(`${BASE}/convert?filename=late.md&job=early-1`, { method: "POST", body: "# Late\n" });
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ code: "CONVERSION_CANCELLED" });
    expect(((await health()).slots as { busyOther: number }).busyOther).toBe(0);
    // The mark is spent: the same id converts if sent again.
    expect((await fetch(`${BASE}/convert?filename=late.md&job=early-1`, { method: "POST", body: "# Late\n" })).status).toBe(200);
  });

  it("refuses a job id that is already running", async () => {
    const held = slowUpload("dup.md", "dup-1");
    await until(async () => ((await health()).slots as { busyOther: number }).busyOther === 1);
    // Another lane, so the slot check passes and the id check answers.
    const res = await fetch(`${BASE}/convert?filename=x.pdf&job=dup-1`, { method: "POST", body: readFileSync(TEXT_PDF) });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "JOB_EXISTS" });
    held.end();
    expect((await held.answer).status).toBe(200);
  });
});
