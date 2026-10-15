import { describe, expect, it } from "vitest";
import { mergeDoclingDocuments } from "./docmerge.mjs";

type Item = { self_ref: string; parent?: { $ref: string }; children?: { $ref: string }[]; captions?: { $ref: string }[]; text?: string };
type Doc = {
  body: { self_ref: string; children: { $ref: string }[] };
  texts: Item[];
  tables: Item[];
  groups: Item[];
  pages: Record<string, unknown>;
};

/** A window's document: a heading, a list group with an item, a table captioned by a text. */
const windowDoc = (page: number, word: string): string =>
  JSON.stringify({
    body: { self_ref: "#/body", children: [{ $ref: "#/texts/0" }, { $ref: "#/groups/0" }, { $ref: "#/tables/0" }] },
    furniture: { self_ref: "#/furniture", children: [] },
    texts: [
      { self_ref: "#/texts/0", parent: { $ref: "#/body" }, text: `${word} heading` },
      { self_ref: "#/texts/1", parent: { $ref: "#/groups/0" }, text: `${word} item` },
      { self_ref: "#/texts/2", parent: { $ref: "#/tables/0" }, text: `${word} caption` },
    ],
    groups: [{ self_ref: "#/groups/0", parent: { $ref: "#/body" }, children: [{ $ref: "#/texts/1" }] }],
    tables: [{ self_ref: "#/tables/0", parent: { $ref: "#/body" }, captions: [{ $ref: "#/texts/2" }] }],
    pictures: [],
    pages: { [String(page)]: { page_no: page } },
  });

describe("joining the documents of a PDF's page windows", () => {
  it("appends each window's items and moves every pointer, so each one still finds its item", () => {
    const doc = JSON.parse(mergeDoclingDocuments([windowDoc(1, "one"), windowDoc(2, "two")])) as Doc;
    expect(doc.texts.map((t) => t.text)).toEqual(["one heading", "one item", "one caption", "two heading", "two item", "two caption"]);
    expect(doc.body.children.map((c) => c.$ref)).toEqual([
      "#/texts/0", "#/groups/0", "#/tables/0", "#/texts/3", "#/groups/1", "#/tables/1",
    ]);
    // Every item is where its own pointer says, and every pointer lands on an item.
    const at = (ref: string) => {
      const [, collection, index] = /^#\/(\w+)\/(\d+)$/.exec(ref) ?? [];
      return (doc as unknown as Record<string, Item[]>)[collection]?.[Number(index)];
    };
    for (const collection of ["texts", "groups", "tables"] as const) {
      doc[collection].forEach((item) => expect(at(item.self_ref)).toBe(item));
    }
    expect(at(doc.groups[1].children![0].$ref)?.text).toBe("two item");
    expect(at(doc.tables[1].captions![0].$ref)?.text).toBe("two caption");
    expect(Object.keys(doc.pages)).toEqual(["1", "2"]);
  });

  it("gives one window back as it was", () => {
    const one = windowDoc(1, "one");
    expect(mergeDoclingDocuments([one])).toBe(one);
  });
});
