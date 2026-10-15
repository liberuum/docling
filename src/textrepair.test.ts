import { describe, expect, it } from "vitest";
import { pageRepairs, repairDocument, repairText } from "./textrepair.mjs";

/** The parts of a docling JSON these tests read. */
type Doc = {
  texts: { text: string; orig?: string }[];
  tables?: { data: { table_cells: { text: string }[]; grid: { text: string }[][] } }[];
};
const parse = (json: string): Doc => JSON.parse(json) as Doc;

// Page 15 of MLSysBook vol. 1, as pdf.js reads it — and as docling.rs 2.30.1 wrote it.
const PAGE = "A Final Word The field of computer architecture has a tradition. We do not conflate novelty with progress. It is flat at the top.";
const DOCLING = "AFinal Word The eld of computer architecture has a tradition. We do not con ate novelty with progress.";

describe("repairing the letters docling.rs loses", () => {
  it("puts back lost ligatures and a capital's space, from the same page's pdf.js text", () => {
    expect(repairText(DOCLING, pageRepairs(PAGE))).toBe(
      "A Final Word The field of computer architecture has a tradition. We do not conflate novelty with progress.",
    );
  });

  it("leaves a broken form alone when it is a real word on the page, or when two words could have made it", () => {
    // "flat" without its ligature is "at" — a word this page writes.
    expect(pageRepairs(PAGE).has("at")).toBe(false);
    // "fiber" and "flber" both lose their ligature as "ber": one form, two meanings — refused.
    const repairs = pageRepairs("the fiber and the flber");
    expect(repairs.has("ber")).toBe(false);
    // Only whole words change: "field" inside "fieldwork" is left alone.
    expect(repairText("eldwork and eld", pageRepairs("the field"))).toBe("eldwork and field");
  });

  it("reads pdf.js's own misread ligatures as letters first", () => {
    // Some of the book's fonts give pdf.js "Ï" for fi and "Ò" for fl; docling.rs drops the glyph.
    const repairs = pageRepairs("Its efÏciency, the trafÏc and ofÒine use, the ﬁeld.");
    expect(repairText("Its ef ciency, the traf c and of ine use, the eld.", repairs)).toBe(
      "Its efficiency, the traffic and offline use, the field.",
    );
  });

  it("mends short words in running text and hyphenated compounds, never a formula's letter", () => {
    const page = "The trade-off analysis, its trade-offs: the model cannot fit on a microcontroller, and they laid off 25 percent.";
    const repairs = pageRepairs(page);
    expect(
      repairText("The trade-o analysis, its trade-o s: the model cannot t on a microcontroller, and they laid o 25 percent.", repairs),
    ).toBe(page);
    // "t" written as a word on the page (a variable in the prose): no lone letter is touched.
    expect(repairText("cannot t on it", pageRepairs("the fit at time t is"))).toBe("cannot t on it");
    // A formula item is docling's reading of math: left alone.
    const doc = JSON.stringify({ texts: [{ label: "formula", text: "x = t on y", prov: [{ page_no: 1 }] }] });
    expect(parse(repairDocument(doc, [page]).json).texts[0].text).toBe("x = t on y");
  });

  it("repairs a docling document's text and table cells page by page", () => {
    const json = JSON.stringify({
      texts: [
        { text: "The eld", orig: "The eld", prov: [{ page_no: 1 }] },
        { text: "The eld", orig: "The eld", prov: [{ page_no: 2 }] },
      ],
      tables: [{ prov: [{ page_no: 1 }], data: { table_cells: [{ text: "con ate" }], grid: [[{ text: "con ate" }]] } }],
    });
    const { json: out, fixes } = repairDocument(json, ["The field. We conflate.", "Nothing here."]);
    const doc = parse(out);
    expect(doc.texts[0].text).toBe("The field");
    expect(doc.texts[0].orig).toBe("The field");
    // Page 2's pdf.js text has no such word: left as docling wrote it.
    expect(doc.texts[1].text).toBe("The eld");
    expect(doc.tables?.[0].data.table_cells[0].text).toBe("conflate");
    expect(doc.tables?.[0].data.grid[0][0].text).toBe("conflate");
    expect(fixes).toBe(4);
    // Nothing to fix: the JSON comes back as given.
    expect(repairDocument(json, ["", ""]).json).toBe(json);
  });
});
