import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { citekeyAction, citekeyFor, citekeyForItem, cslName, keylessPapers, mintCitekey } from "../src/citekeys.js";
import { loadConfig } from "../src/config.js";
import { openData, openIndex } from "../src/db.js";
import type { Metadata } from "../src/lookup.js";
import type { Stores } from "../src/papers.js";
import { adminCitekeys } from "../src/web/library.js";
import { ToolRefused, setZoteroConnector } from "../src/zoteroMcp.js";

/** Citekeys papers-mcp mints for papers filed through the Web API, which Better BibTeX never sees (src/citekeys.ts). */

let s: Stores;

function putItem(key: string, title: string, creators: { type?: string; name: string }[], year: number | null, citekey: string | null = null) {
  s.db.prepare("INSERT INTO items (key, version, item_type, title, creators, year, citekey, data) VALUES (?, 1, 'journalArticle', ?, ?, ?, ?, '{}')")
    .run(key, title, JSON.stringify(creators), year, citekey);
}

const meta = (title: string, authors: string[], year: number | null, source = "Crossref") => ({ title, authors, year, source }) as unknown as Metadata;

beforeEach(() => {
  s = { db: openIndex(":memory:"), data: openData(":memory:"), config: loadConfig({ PAPERS_QUOTE_MCP_URL: "off", PAPERS_CORPUS_URL: "off", PAPERS_UPLOAD_DIR: "off", PAPERS_HOLDINGS_URL: "off", PAPERS_ZOTERO_MCP_URL: "http://zotero.test/mcp" }) };
});

afterEach(() => setZoteroConnector(null));

describe("minting", () => {
  it("reads names as lookups and Zotero give them", () => {
    expect(cslName("Doe, Ann")).toEqual({ family: "Doe", given: "Ann" });
    expect(cslName("Ann B. Doe")).toEqual({ family: "Doe", given: "Ann B." });
    expect(cslName("Van der Berg JA", "PubMed")).toEqual({ family: "Van der Berg", given: "JA" });
    expect(cslName("UNESCO")).toEqual({ literal: "UNESCO" });
  });

  it("makes author-year-word keys, suffixed past the library's and those promised to filings", () => {
    expect(citekeyFor(s, meta("The Productivity of Work", ["Norton, Mike"], 2014))?.key).toBe("norton2014productivity");
    putItem("K1", "Productivity Again", [{ type: "author", name: "Norton, Mike" }], 2014, "norton2014productivity");
    expect(citekeyFor(s, meta("The Productivity of Work", ["Norton, Mike"], 2014))?.key).toBe("norton2014productivitya");
    s.data.prepare("INSERT INTO intake (ident, input, status, detail, created_at, updated_at) VALUES ('upload:x', 'x', 'prepared', ?, ?, ?)")
      .run(JSON.stringify([{ tool: "zotero_update_item", arguments: { item_key: "<the key zotero_add_item returned>", fields: { citation_key: "norton2014productivitya" } } }]), new Date().toISOString(), new Date().toISOString());
    expect(mintCitekey(s, { title: "The Productivity of Work", author: [{ family: "Norton", given: "Mike" }], issued: { "date-parts": [[2014]] } })).toBe("norton2014productivityb");
  });

  it("writes a new item's key once zotero_add_item names it, and an existing item's at once, unless it has one", () => {
    expect(citekeyFor(s, meta("Liberty", ["Taylor, Charles"], 1979))?.call).toEqual({
      tool: "zotero_update_item", arguments: { item_key: "<the key zotero_add_item returned>", fields: { citation_key: "taylor1979liberty" } }, when: "added",
    });
    const item = { key: "ITEM0001", title: "Liberty", creators: JSON.stringify([{ type: "editor", name: "Ed, Ito" }, { type: "author", name: "Taylor, Charles" }]), year: 1979, citekey: null };
    expect(citekeyForItem(s, item)?.call).toEqual({ tool: "zotero_update_item", arguments: { item_key: "ITEM0001", fields: { citation_key: "taylor1979liberty" } } });
    expect(citekeyForItem(s, { ...item, citekey: "taylor1979" })).toBeNull();
  });
});

describe("the Citekeys tab", () => {
  beforeEach(() => {
    putItem("NEW00001", "What's Wrong with Negative Liberty", [{ type: "author", name: "Taylor, Charles" }], 2017);
    putItem("NEW00002", "What's Wrong Here", [{ type: "author", name: "Taylor, Charles" }], 2017);
    putItem("HAS00001", "Other Work", [{ type: "author", name: "Roe, Ray" }], 2001, "roe2001other");
  });

  it("proposes a key for each paper without one, unique within the list", () => {
    const keys = keylessPapers(s).map((p) => p.proposed);
    expect(keys).toEqual(["taylor2017whats", "taylor2017whatsa"]);
    const html = adminCitekeys(s, { publicLevel: "none" });
    expect(html).toContain('name="key:NEW00001" value="taylor2017whatsa"');
    expect(html).toContain("Write the ticked citekeys to Zotero");
  });

  it("writes the ticked keys as edited, and leaves out a taken, malformed, or already-keyed one", async () => {
    const calls: { tool: string; args: Record<string, unknown> }[] = [];
    setZoteroConnector(async () => ({
      async call(tool, args) {
        calls.push({ tool, args });
        if (args.item_key === "NEW00002") throw new ToolRefused("Error: item locked");
        return "Updated.";
      },
      async close() {},
    }));
    const form = new URLSearchParams([
      ["item", "NEW00001"], ["key:NEW00001", " taylor2017negative "],
      ["item", "NEW00002"], ["key:NEW00002", "taylor2017here"],
      ["item", "HAS00001"], ["key:HAS00001", "roe2001x"],
    ]);
    const out = await citekeyAction(s, form);
    expect(calls).toEqual([
      { tool: "zotero_update_item", args: { item_key: "NEW00001", fields: { citation_key: "taylor2017negative" } } },
      { tool: "zotero_update_item", args: { item_key: "NEW00002", fields: { citation_key: "taylor2017here" } } },
    ]);
    expect(out.sync).toBe(true);
    expect(out.message).toContain("Wrote 1 citekey to Zotero");
    expect(out.message).toContain("HAS00001: has roe2001other already");
    expect(out.message).toContain("NEW00002: Error: item locked");

    calls.length = 0;
    const bad = await citekeyAction(s, new URLSearchParams([["item", "NEW00001"], ["key:NEW00001", "roe2001other"], ["item", "NEW00002"], ["key:NEW00002", "two words"]]));
    expect(calls).toEqual([]);
    expect(bad).toMatchObject({ sync: false });
    expect(bad.message).toContain("roe2001other is taken");
    expect(bad.message).toContain("isn't a citekey");
  });
});
