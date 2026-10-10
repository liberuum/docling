import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { download, fetchModelsInNode, modelPlan } from "./fetch-node.mjs";

const ok = (body: string | Buffer) => new Response(body, { status: 200 });
const home = () => mkdtempSync(join(tmpdir(), "docling-fetch-node-"));
const noWait = async () => {};

describe("the plan", () => {
  it("fetches no pdfium any more — docling.rs 2.x renders pages itself", () => {
    expect(modelPlan().some((item) => item.dest.includes("pdfium"))).toBe(false);
  });
  it("carries 2.13's PP-OCRv6 recognizer and its dictionary, optional, with a mirror each", () => {
    for (const dest of [".models/ocr_rec_v6.onnx", ".models/ocr_rec_v6_dict.txt"]) {
      const item = modelPlan().find((i) => i.dest === dest);
      expect(item).toMatchObject({ optional: true });
      expect(item?.urls).toHaveLength(2);
    }
  });
});

describe("one download", () => {
  it("retries a transient answer and lands the file whole", async () => {
    const dir = home();
    const f = vi.fn().mockResolvedValueOnce(new Response("busy", { status: 503 })).mockResolvedValueOnce(ok("weights"));
    await download("https://x/a.onnx", join(dir, "a.onnx"), { fetchImpl: f, wait: noWait });
    expect(readFileSync(join(dir, "a.onnx"), "utf8")).toBe("weights");
    expect(existsSync(join(dir, "a.onnx.download"))).toBe(false);
    expect(f).toHaveBeenCalledTimes(2);
  });
  it("fails a 404 at once — mirrors and optional files rely on it", async () => {
    const f = vi.fn().mockResolvedValue(new Response("", { status: 404 }));
    await expect(download("https://x/b", join(home(), "b"), { fetchImpl: f, wait: noWait })).rejects.toThrow(/404/);
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe("the whole fetch", () => {
  function network(missing: string[] = []) {
    return vi.fn((url: string) =>
      Promise.resolve(missing.some((m) => url.includes(m)) ? new Response("", { status: 404 }) : ok(`content of ${url.split("/").pop()}`)),
    );
  }

  it("fetches every model into .models/, and nothing into .pdfium/", async () => {
    const dir = home();
    const lines: string[] = [];
    await fetchModelsInNode({ home: dir, fetchImpl: network(), log: (l: string) => lines.push(l), wait: noWait });
    for (const item of modelPlan()) expect(existsSync(join(dir, item.dest))).toBe(true);
    expect(lines).toContain("  > .models/layout_heron.onnx");
    expect(existsSync(join(dir, ".pdfium"))).toBe(false);
  });

  it("falls back to the next mirror, skips a missing optional file, and fails on a missing required one", async () => {
    const dir = home();
    const lines: string[] = [];
    await fetchModelsInNode({ home: dir, fetchImpl: network(["models-v1/ocr_det.onnx", "decoder_kv_int8.onnx"]), log: (l: string) => lines.push(l), wait: noWait });
    expect(readFileSync(join(dir, ".models/ocr_det.onnx"), "utf8")).toContain("PP-OCRv6_det_small.onnx");
    expect(existsSync(join(dir, ".models/tableformer/decoder_kv_int8.onnx"))).toBe(false);
    await expect(fetchModelsInNode({ home: home(), fetchImpl: network(["layout_heron.onnx"]), log: () => {}, wait: noWait })).rejects.toThrow("could not fetch .models/layout_heron.onnx");
  });

  it("keeps files already present, and fetches only the one file asked for", async () => {
    const dir = home();
    mkdirSync(join(dir, ".models"), { recursive: true });
    writeFileSync(join(dir, ".models/layout_heron.onnx"), "mine");
    const lines: string[] = [];
    await fetchModelsInNode({ home: dir, fetchImpl: network(), log: (l: string) => lines.push(l), wait: noWait });
    expect(readFileSync(join(dir, ".models/layout_heron.onnx"), "utf8")).toBe("mine");
    expect(lines).toContain("  = .models/layout_heron.onnx (already present)");
    const only = home();
    await fetchModelsInNode({ home: only, fetchImpl: network(), log: () => {}, only: ".models/en_dict.txt", wait: noWait });
    expect(existsSync(join(only, ".models/en_dict.txt"))).toBe(true);
    expect(existsSync(join(only, ".models/layout_heron.onnx"))).toBe(false);
    await expect(fetchModelsInNode({ home: home(), fetchImpl: network(), log: () => {}, only: ".models/nope.onnx", wait: noWait })).rejects.toThrow(/not one of the model files/);
  });
});
