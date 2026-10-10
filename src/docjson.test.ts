import { readFileSync } from "node:fs";
import type * as DoclingRs from "docling.rs";
import { describe, expect, it } from "vitest";
import { restorePlaceholders } from "./docjson.mjs";

const PAPER = new URL("./fixtures/paper.docling.json", import.meta.url);

describe("restorePlaceholders", () => {
  it("puts back the formula and image comments the JSON render escapes, and nothing else", () => {
    const rendered = "A\n\n&lt;!-- formula-not-decoded --&gt;\n\n&lt;!-- image --&gt;\n\nGSM8K &gt; MAWPS &lt;b&gt;";
    expect(restorePlaceholders(rendered)).toBe(
      "A\n\n<!-- formula-not-decoded -->\n\n<!-- image -->\n\nGSM8K &gt; MAWPS &lt;b&gt;",
    );
  });

  it("restores every formula placeholder of a real document rendered from its docling JSON", async () => {
    let library: typeof DoclingRs;
    try {
      library = await import("docling.rs");
    } catch {
      return; // the binding is optional here; the pure case above still runs
    }
    const json = readFileSync(PAPER, "utf8");
    const formulas = (JSON.parse(json) as { texts?: { text?: string }[] }).texts?.filter((t) =>
      (t.text ?? "").includes("formula-not-decoded"),
    ).length ?? 0;
    const rendered = await library.convertAsync(
      { name: "paper.json", data: Buffer.from(json), format: "json_docling" },
      { to: "markdown" },
    );
    const restored = restorePlaceholders(rendered.content);
    expect(restored).not.toContain("&lt;!-- formula-not-decoded --&gt;");
    expect(restored.split("<!-- formula-not-decoded -->").length - 1).toBe(formulas);
  });
});
