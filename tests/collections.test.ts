import { afterEach, describe, expect, it, vi } from "vitest";
import { openIndex, setMeta } from "../src/db.js";
import { syncCollections } from "../src/zotero.js";

const config = { apiBase: "http://zotero.test", library: "users/1" };
const answer = (status: number, body: unknown, total?: number) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...(total !== undefined ? { "total-results": String(total) } : {}) } });

afterEach(() => vi.unstubAllGlobals());

describe("syncCollections", () => {
  it("stores the library's collections, and refetches only when the library version moves", async () => {
    const db = openIndex(":memory:");
    setMeta(db, "zotero_version", "5");
    const fetch = vi.fn(async () => answer(200, [{ key: "C1", data: { name: "Work", parentCollection: false } }, { key: "C2", data: { name: "Skills", parentCollection: "C1" } }], 2));
    vi.stubGlobal("fetch", fetch);
    expect(await syncCollections(db, config)).toBe(true);
    expect(db.prepare("SELECT key, name, parent_key FROM collections ORDER BY key").all()).toEqual([
      { key: "C1", name: "Work", parent_key: null }, { key: "C2", name: "Skills", parent_key: "C1" },
    ]);
    await syncCollections(db, config);
    expect(fetch).toHaveBeenCalledTimes(1);
    setMeta(db, "zotero_version", "6");
    await syncCollections(db, config);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps what it has when the API doesn't serve collections, as holdings-mcp's mirror doesn't", async () => {
    const db = openIndex(":memory:");
    db.prepare("INSERT INTO collections (key, name) VALUES ('C1', 'Work')").run();
    vi.stubGlobal("fetch", vi.fn(async () => answer(404, { error: "Not found" })));
    expect(await syncCollections(db, config)).toBe(false);
    expect(db.prepare("SELECT COUNT(*) FROM collections").pluck().get()).toBe(1);
  });
});
