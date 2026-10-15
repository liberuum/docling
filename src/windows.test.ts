import { describe, expect, it } from "vitest";
import { backMatterPages, indexLikePage, planWindows, WINDOW_PAGES } from "./windows.mjs";

const indexPage = Array.from({ length: 20 }, (_, i) => `Term number ${i}, ${600 + i}`).join("\n");
const prosePage = Array.from({ length: 20 }, (_, i) => `A sentence of running text, line ${i} of the chapter.`).join("\n");

describe("reading a long PDF in windows", () => {
  it("takes the book's Index from its outline and reads it apart, the rest in windows", () => {
    // MLSysBook vol. 1: 1,005 pages, the Index from page 965.
    const windows = planWindows({
      pages: 1005,
      outline: [
        { title: "Foreword", page: 5 },
        { title: "Introduction", page: 37 },
        { title: "Glossary", page: 913 },
        { title: "Index", page: 965 },
      ],
    });
    expect(windows?.every((w) => w.to - w.from + 1 <= WINDOW_PAGES)).toBe(true);
    // Every page in exactly one window, in order.
    expect(windows?.[0].from).toBe(1);
    expect(windows?.at(-1)?.to).toBe(1005);
    windows?.slice(1).forEach((w, i) => expect(w.from).toBe(windows[i].to + 1));
    // Glossary and Index read without TableFormer, nothing else.
    expect(windows?.filter((w) => w.backMatter).map((w) => [w.from, w.to])).toEqual([[913, 1005]]);
  });

  it("finds an index from its pages when the PDF has no outline", () => {
    expect(indexLikePage(indexPage)).toBe(true);
    expect(indexLikePage(prosePage)).toBe(false);
    expect([...backMatterPages({ pages: 4, pageTexts: [prosePage, prosePage, indexPage, indexPage] })]).toEqual([3, 4]);
  });

  it("reads a short PDF with no back matter in one go", () => {
    expect(planWindows({ pages: 60, pageTexts: Array(60).fill(prosePage) })).toBeNull();
    // A short one with an index still reads the index apart.
    expect(planWindows({ pages: 4, pageTexts: [prosePage, prosePage, indexPage, indexPage] })).toEqual([
      { from: 1, to: 2, backMatter: false },
      { from: 3, to: 4, backMatter: true },
    ]);
  });
});
