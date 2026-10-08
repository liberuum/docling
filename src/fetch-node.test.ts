import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { download, fetchModelsInNode, modelPlan, pdfiumPlan, tgzMember } from "./fetch-node.mjs";

/** A minimal ustar archive of the given files, gzipped — the shape of bblanchon's pdfium releases. */
function tgz(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const header = Buffer.alloc(512);
    header.write(name, 0, "utf8");
    header.write(Buffer.byteLength(content).toString(8).padStart(11, "0") + "\0", 124, "utf8");
    header.write("ustar\0", 257, "utf8");
    blocks.push(header, Buffer.from(content), Buffer.alloc((512 - (Buffer.byteLength(content) % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}
const ok = (body: string | Buffer) => new Response(body, { status: 200 });
const home = () => mkdtempSync(join(tmpdir(), "docling-fetch-node-"));
const noWait = async () => {};

describe("pdfium per platform", () => {
  it("takes the release's own library on Linux x64, and bblanchon's prebuilt elsewhere — bin/pdfium.dll on Windows", () => {
    expect(pdfiumPlan("linux", "x64")).toMatchObject({ kind: "file", dest: ".pdfium/lib/libpdfium.so" });
    expect(pdfiumPlan("win32", "x64")).toMatchObject({ kind: "tgz", member: "bin/pdfium.dll", dest: ".pdfium/lib/pdfium.dll", url: expect.stringContaining("pdfium-win-x64.tgz") });
    expect(pdfiumPlan("darwin", "arm64")).toMatchObject({ kind: "tgz", member: "lib/libpdfium.dylib", dest: ".pdfium/lib/libpdfium.dylib", url: expect.stringContaining("pdfium-mac-arm64.tgz") });
    expect(pdfiumPlan("linux", "arm64")).toMatchObject({ kind: "tgz", member: "lib/libpdfium.so" });
    expect(pdfiumPlan("win32", "ia32")).toBeNull();
  });
  it("finds one member of a gzipped tar", () => {
    const archive = tgz({ "bin/pdfium.dll": "DLL", "lib/pdfium.dll.lib": "LIB" });
    expect(tgzMember(archive, "bin/pdfium.dll")?.toString()).toBe("DLL");
    expect(tgzMember(archive, "bin/missing.dll")).toBeNull();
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
    return vi.fn(async (url: string) => {
      if (missing.some((m) => url.includes(m))) return new Response("", { status: 404 });
      if (url.includes("pdfium-win-x64.tgz")) return ok(tgz({ "bin/pdfium.dll": "PDFIUM-DLL", "lib/pdfium.dll.lib": "LIB" }));
      return ok(`content of ${url.split("/").pop()}`);
    });
  }

  it("on Windows, places pdfium.dll where the binding looks and fetches every required model", async () => {
    const dir = home();
    const lines: string[] = [];
    await fetchModelsInNode({ home: dir, platform: "win32", arch: "x64", fetchImpl: network(), log: (l: string) => lines.push(l), wait: noWait });
    expect(readFileSync(join(dir, ".pdfium/lib/pdfium.dll"), "utf8")).toBe("PDFIUM-DLL");
    for (const item of modelPlan()) expect(existsSync(join(dir, item.dest))).toBe(true);
    expect(lines).toContain("  > .pdfium/lib/pdfium.dll");
    expect(lines).toContain("  > .models/layout_heron.onnx");
    expect(existsSync(join(dir, ".pdfium/pdfium.tgz"))).toBe(false);
  });

  it("falls back to the next mirror, skips a missing optional file, and fails on a missing required one", async () => {
    const dir = home();
    const lines: string[] = [];
    await fetchModelsInNode({ home: dir, platform: "linux", arch: "x64", fetchImpl: network(["models-v1/ocr_det.onnx", "decoder_kv_int8.onnx"]), log: (l: string) => lines.push(l), wait: noWait });
    expect(readFileSync(join(dir, ".models/ocr_det.onnx"), "utf8")).toContain("PP-OCRv6_det_small.onnx");
    expect(existsSync(join(dir, ".models/tableformer/decoder_kv_int8.onnx"))).toBe(false);
    await expect(fetchModelsInNode({ home: home(), platform: "linux", arch: "x64", fetchImpl: network(["layout_heron.onnx"]), log: () => {}, wait: noWait })).rejects.toThrow("could not fetch .models/layout_heron.onnx");
  });

  it("keeps files already present, and fetches only pdfium when asked", async () => {
    const dir = home();
    mkdirSync(join(dir, ".models"), { recursive: true });
    writeFileSync(join(dir, ".models/layout_heron.onnx"), "mine");
    const f = network();
    const lines: string[] = [];
    await fetchModelsInNode({ home: dir, platform: "linux", arch: "x64", fetchImpl: f, log: (l: string) => lines.push(l), wait: noWait });
    expect(readFileSync(join(dir, ".models/layout_heron.onnx"), "utf8")).toBe("mine");
    expect(lines).toContain("  = .models/layout_heron.onnx (already present)");
    const only = home();
    const g = network();
    await fetchModelsInNode({ home: only, platform: "win32", arch: "x64", fetchImpl: g, log: () => {}, only: "pdfium", wait: noWait });
    expect(existsSync(join(only, ".pdfium/lib/pdfium.dll"))).toBe(true);
    expect(existsSync(join(only, ".models"))).toBe(false);
  });
});
