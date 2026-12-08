import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pdfFileName, aliasesOf, citekeyAction, citekeyFor, citekeyForItem, cslName, cslOf, followsRule, keylessPapers, mintCitekey, offRulePapers, replaceCalls } from "../src/citekeys.js";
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
    expect(cslName("World Health Organization", "Crossref")).toEqual({ literal: "World Health Organization" });
    // OpenAlex and arXiv don't mark groups: an organization's word in the name makes it one, kept whole.
    expect(cslName("World Health Organization", "OpenAlex")).toEqual({ literal: "World Health Organization" });
    expect(cslName("ATLAS Collaboration", "arXiv")).toEqual({ literal: "ATLAS Collaboration" });
    expect(cslName("Ann Grouper", "OpenAlex")).toEqual({ family: "Grouper", given: "Ann" });
    // PubMed says which names are groups, whatever words they use.
    expect(cslName("Lancet Countdown", "PubMed", true)).toEqual({ literal: "Lancet Countdown" });
    expect(cslOf({ title: "T", authors: ["Doe JA", "Lancet Countdown"], groups: ["Lancet Countdown"], year: 2020 }, "PubMed").author)
      .toEqual([{ family: "Doe", given: "JA" }, { literal: "Lancet Countdown" }]);
    expect(citekeyFor(s, meta("Global Report on Health", ["World Health Organization"], 2020))?.key).toBe("who2020global");
    // A trailing credential isn't the author (@jmajerus/citekey 1.1.0).
    expect(citekeyFor(s, meta("Overcoming Loss", ["Maureen Duffy Ph.D."], 2013, "OpenAlex"))?.key).toBe("duffy2013overcoming");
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
    // The first key is held for its filing, so the next paper gets the suffix.
    expect(citekeyForItem(s, item)?.call).toEqual({ tool: "zotero_update_item", arguments: { item_key: "ITEM0001", fields: { citation_key: "taylor1979libertya" } } });
    expect(citekeyForItem(s, { ...item, citekey: "taylor1979" })).toBeNull();
  });
});

describe("organizations and reservations", () => {
  it("keys an organization in Zotero by its acronym, from the item's own record", () => {
    s.db.prepare("INSERT INTO items (key, version, item_type, title, creators, year, data) VALUES ('ORG00001', 1, 'report', 'Global Report on Health', ?, 2020, ?)")
      .run(JSON.stringify([{ type: "author", name: "World Health Organization" }]), JSON.stringify({ creators: [{ creatorType: "author", name: "World Health Organization" }] }));
    expect(keylessPapers(s)[0].proposed).toBe("who2020global");
  });

  it("holds a minted key after its filing is sent, until the index has it", () => {
    const first = citekeyFor(s, meta("Liberty", ["Taylor, Charles"], 1979))!;
    s.data.prepare("INSERT INTO intake (ident, input, status, detail, created_at, updated_at) VALUES ('upload:y', 'y', 'sent', '{\"sent_at\":\"now\"}', ?, ?)").run(new Date().toISOString(), new Date().toISOString());
    expect(citekeyFor(s, meta("Liberty", ["Taylor, Charles"], 1979))?.key).toBe(`${first.key}a`);
    putItem("SYNCED01", "Liberty", [{ type: "author", name: "Taylor, Charles" }], 1979, first.key);
    keylessPapers(s);
    expect(s.data.prepare("SELECT citekey FROM citekey_reservations ORDER BY citekey").pluck().all()).toEqual(["taylor1979libertya"]);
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

  it("offers each author's key, and leaves a paper with no year unticked and unminted at filing", () => {
    putItem("TWO00001", "Joint Work on Mobility", [{ type: "author", name: "Jones, Ann" }, { type: "author", name: "Smith, Bo" }], 2019);
    putItem("NOYEAR01", "Undated Notes", [{ type: "author", name: "Roe, Ray" }], null);
    const papers = Object.fromEntries(keylessPapers(s).map((p) => [p.key, p]));
    expect(papers.TWO00001).toMatchObject({ proposed: "jones2019joint", options: ["jones2019joint", "smith2019joint"], blockers: [] });
    expect(papers.NOYEAR01.blockers).toEqual(["no year"]);
    const html = adminCitekeys(s, { publicLevel: "none" });
    expect(html).toContain('<datalist id="ck-TWO00001"><option value="jones2019joint"><option value="smith2019joint"></datalist>');
    expect(html).toContain('name="item" value="NOYEAR01" aria-label');
    expect(html).toContain("no year: fix the record in Zotero");
    expect(citekeyFor(s, meta("Undated Notes", ["Roe, Ray"], null))).toBeNull();
    expect(citekeyFor(s, meta("Anonymous Notes", [], 2001))).toBeNull();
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
    expect(out.message).toContain('"Other Work" (HAS00001): has roe2001other already');
    expect(out.message).toContain(`"What's Wrong Here" (NEW00002): Error: item locked`);

    // Written, or refused and free again: a written key is held until the sync; the refused one is not.
    expect(s.data.prepare("SELECT citekey FROM citekey_reservations").pluck().all()).toEqual(["taylor2017negative"]);
    expect(keylessPapers(s).find((p) => p.key === "NEW00001")?.proposed).not.toBe("taylor2017negative");

    calls.length = 0;
    const bad = await citekeyAction(s, new URLSearchParams([["item", "NEW00001"], ["key:NEW00001", "roe2001other"], ["item", "NEW00002"], ["key:NEW00002", "two words"]]));
    expect(calls).toEqual([]);
    expect(bad).toMatchObject({ sync: false });
    expect(bad.message).toContain("roe2001other is taken");
    expect(bad.message).toContain("isn't a citekey");
  });
});

describe("keys that don't follow the rule", () => {
  const putKeyed = (key: string, citekey: string, extra?: string) =>
    s.db.prepare("INSERT INTO items (key, version, item_type, title, creators, year, citekey, data) VALUES (?, 1, 'journalArticle', 'Joint Work on Mobility', ?, 2019, ?, ?)")
      .run(key, JSON.stringify([{ type: "author", name: "Jones, Ann" }, { type: "author", name: "Smith, Bo" }]), citekey, JSON.stringify({ extra }));

  it("knows the rule's keys by any author, with or without a suffix", () => {
    const csl = { title: "Joint Work on Mobility", author: [{ family: "Jones", given: "Ann" }, { family: "Smith", given: "Bo" }], issued: { "date-parts": [[2019]] } };
    for (const key of ["jones2019joint", "Smith2019Joint", "jones2019jointb"]) expect(followsRule(key, csl), key).toBe(true);
    for (const key of ["JonesSmith2019", "jones2019jointab", "jones2018joint"]) expect(followsRule(key, csl), key).toBe(false);
  });

  it("keeps the old key with the aliases already there, and the Extra line in step", () => {
    expect(aliasesOf("Something: else\ntex.ids: a1, b2\n")).toEqual(["a1", "b2"]);
    // Every line counts: set_keys keeps only the first "tex.ids:" line, so the merged value carries the second's.
    expect(aliasesOf("tex.ids: a1\nnote\nTEX.IDS: @b2, a1")).toEqual(["a1", "b2"]);
    expect(replaceCalls("ITEM0001", "OldKey99", "jones2019joint", "tex.ids: a1\ntex.ids: b2")[0].arguments.set_keys).toEqual({ "tex.ids": "a1, b2, OldKey99" });
    expect(replaceCalls("ITEM0001", "OldKey99", "jones2019joint", "tex.ids: older1\nCitation Key: OldKey99")).toEqual([
      { tool: "zotero_batch_update", arguments: { item_keys: ["ITEM0001"], set_keys: { "tex.ids": "older1, OldKey99", "Citation Key": "jones2019joint" } } },
      { tool: "zotero_update_item", arguments: { item_key: "ITEM0001", fields: { citation_key: "jones2019joint" } } },
    ]);
    expect(replaceCalls("ITEM0001", "OldKey99", "jones2019joint", "tex.ids: OldKey99")[0].arguments.set_keys).toEqual({ "tex.ids": "OldKey99" });
  });

  it("lists off-rule keys unticked, and replaces the ticked ones, alias first", async () => {
    putKeyed("OLD00001", "JonesSmith2019", "tex.ids: js19");
    putKeyed("OLD00002", "jones2019joint");
    putKeyed("OLD00003", "MobilityPaper");
    expect(offRulePapers(s).map((p) => [p.key, p.options[0], p.aliases])).toEqual([
      ["OLD00001", "jones2019jointa", ["js19"]], ["OLD00003", "jones2019jointb", []],
    ]);
    const html = adminCitekeys(s, { publicLevel: "none" });
    expect(html).toContain('name="item" value="OLD00001" aria-label="Replace this key">');
    expect(html).toContain('<datalist id="rk-OLD00001"><option value="jones2019jointa"><option value="smith2019joint"></datalist>');

    const calls: { tool: string; args: Record<string, unknown> }[] = [];
    setZoteroConnector(async () => ({
      async call(tool, args) {
        calls.push({ tool, args });
        if (tool === "zotero_batch_update" && (args.item_keys as string[])[0] === "OLD00003") throw new ToolRefused("Error: locked");
        return "Done.";
      },
      async close() {},
    }));
    const out = await citekeyAction(s, new URLSearchParams([
      ["do", "replace"],
      ["item", "OLD00001"], ["was:OLD00001", "JonesSmith2019"], ["key:OLD00001", "smith2019joint"],
      ["item", "OLD00003"], ["was:OLD00003", "MobilityPaper"], ["key:OLD00003", "jones2019jointb"],
      ["item", "OLD00002"], ["was:OLD00002", "somethingelse"], ["key:OLD00002", "jones2019jointc"],
    ]));
    expect(calls).toEqual([
      { tool: "zotero_batch_update", args: { item_keys: ["OLD00001"], set_keys: { "tex.ids": "js19, JonesSmith2019" } } },
      { tool: "zotero_update_item", args: { item_key: "OLD00001", fields: { citation_key: "smith2019joint" } } },
      { tool: "zotero_batch_update", args: { item_keys: ["OLD00003"], set_keys: { "tex.ids": "MobilityPaper" } } },
    ]);
    expect(out.sync).toBe(true);
    expect(out.message).toContain("Replaced 1 citekey in Zotero, each old key kept as an alias");
    expect(out.message).toContain('"Joint Work on Mobility" (OLD00003): Error: locked');
    expect(out.message).toContain('"Joint Work on Mobility" (OLD00002): its key is jones2019joint now, not somethingelse');
    expect(s.data.prepare("SELECT citekey FROM citekey_reservations").pluck().all()).toEqual(["smith2019joint"]);

    // A raw "tex.ids=" line can't be merged through set_keys: left to Zotero, nothing written, the key free again.
    putKeyed("RAW00001", "RawKey", "tex.ids= older");
    calls.length = 0;
    const raw = await citekeyAction(s, new URLSearchParams([["do", "replace"], ["item", "RAW00001"], ["was:RAW00001", "RawKey"], ["key:RAW00001", "jones2019jointd"]]));
    expect(calls).toEqual([]);
    expect(raw.message).toContain('has a "tex.ids=" line');
    expect(s.data.prepare("SELECT citekey FROM citekey_reservations WHERE citekey = 'jones2019jointd'").get()).toBeUndefined();
  });
});

describe("PDF names in Zotero", () => {
  it("names a file as Zotero's own rename does, never by a hash", () => {
    const y = (n: number) => ({ "date-parts": [[n]] });
    expect(pdfFileName({ title: "What's Wrong With Negative Liberty", author: [{ family: "Taylor", given: "Charles" }], issued: y(2017) })).toBe("Taylor - 2017 - What's Wrong With Negative Liberty.pdf");
    expect(pdfFileName({ title: "Joint", author: [{ family: "Jones" }, { family: "Smith" }], issued: y(2019) })).toBe("Jones and Smith - 2019 - Joint.pdf");
    expect(pdfFileName({ title: "Many", author: [{ family: "A" }, { family: "B" }, { family: "C" }], issued: y(2001) })).toBe("A et al. - 2001 - Many.pdf");
    expect(pdfFileName({ title: "Global Report: Health/Care?", author: [{ literal: "World Health Organization" }], issued: y(2020) })).toBe("World Health Organization - 2020 - Global Report HealthCare.pdf");
    // As Zotero names it: the title cut at exactly 100 characters (subtitle kept), deleted characters leave no space,
    // and a missing part takes its " - " with it.
    const long = `Already Here: ${"word ".repeat(30)}`;
    expect(pdfFileName({ title: long, author: [{ family: "Roe" }], issued: y(2020) })).toBe(`Roe - 2020 - ${long.substring(0, 100).trim().replace(":", "")}.pdf`);
    expect(pdfFileName({ title: "", author: [{ family: "Roe" }], issued: y(2020) })).toBe("Roe - 2020.pdf");
    expect(pdfFileName({ title: "<i>Homo</i> sapiens\tnow\u200B.", issued: y(2020) })).toBe("2020 - Homo sapiens now..pdf");
    expect(pdfFileName({ title: "Why 𝜋 Matters 🙂", issued: y(2020) })).toBe("2020 - Why  Matters .pdf");
  });
});

describe("papers as people read them", () => {
  it("names a paper by its citekey, else a short title with the Zotero key in brackets", async () => {
    const { paperName, paperText, shortTitle } = await import("../src/web/layout.js");
    expect(paperName({ key: "A3SFVZWG", citekey: "taylor2017whats", title: "x" })).toBe("<code>taylor2017whats</code>");
    expect(paperName({ key: "A3SFVZWG", citekey: null, title: "What's Wrong With Negative Liberty" })).toBe('What&#39;s Wrong With Negative Liberty <span class="note">(A3SFVZWG)</span>');
    expect(paperText({ key: "QG8TSDAQ", citekey: null, title: "Liberty: A Study of Freedom" })).toBe('"Liberty" (QG8TSDAQ)');
    expect(shortTitle("The Long Title Of A Paper That Goes On And On Past The Limit")).toBe("The Long Title Of A Paper That Goes On…");
    expect(shortTitle("")).toBe("Untitled");
  });
});
