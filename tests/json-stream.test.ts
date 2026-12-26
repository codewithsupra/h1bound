import { describe, expect, it } from "vitest";
import { jsonArrayItems } from "@/lib/ingest/json-stream";
import { fetchBoard, streamBoard, type NormalizedJob } from "@/lib/ingest/ats";
import { refreshAll } from "@/lib/ingest/refresh";

async function* pieces(text: string, size: number) {
  const bytes = new TextEncoder().encode(text);
  for (let i = 0; i < bytes.length; i += size) yield bytes.slice(i, i + size);
}
async function collect<T>(it: AsyncIterable<T>) { const out: T[] = []; for await (const x of it) out.push(x); return out; }

const jobs = [{ id: 1, t: 'quote " brace } ] \\' }, { id: 2, nested: { jobs: [{ no: 1 }] }, t: "Zoë – 東京 🚀" }, { id: 3, list: [[1], {}] }];

describe("jsonArrayItems", () => {
  it("gives the same items as JSON.parse wherever the network splits the bytes", async () => {
    const doc = JSON.stringify({ meta: { jobs: [{ wrong: true }] }, other: ["jobs", { x: 1 }], jobs, after: [{ y: 1 }], total: 3 });
    for (let size = 1; size <= 40; size++) expect(await collect(jsonArrayItems(pieces(doc, size), "jobs"))).toEqual(jobs);
    for (const size of [1, 7, 1000]) expect(await collect(jsonArrayItems(pieces(JSON.stringify(jobs, null, 2), size), null))).toEqual(jobs);
  });
  it("handles empty and missing lists", async () => {
    expect(await collect(jsonArrayItems(pieces('{"jobs":[]}', 3), "jobs"))).toEqual([]);
    expect(await collect(jsonArrayItems(pieces('{"error":"x"}', 3), "jobs"))).toEqual([]);
    expect(await collect(jsonArrayItems(pieces("[]", 1), null))).toEqual([]);
  });
  it("throws on a cut-off or non-JSON response instead of returning a short list", async () => {
    const doc = JSON.stringify({ jobs });
    for (const cut of [1, 20, doc.length - 2, doc.length - 1]) await expect(collect(jsonArrayItems(pieces(doc.slice(0, cut), 8), "jobs"))).rejects.toThrow();
    await expect(collect(jsonArrayItems(pieces("<html>down</html>", 8), "jobs"))).rejects.toThrow("not JSON");
    await expect(collect(jsonArrayItems(pieces("", 8), "jobs"))).rejects.toThrow();
  });
});

describe("streamBoard", () => {
  const docs = {
    greenhouse: { jobs: [{ id: 1, title: "SWE", absolute_url: "u", location: { name: "London" }, content: "&lt;p&gt;Hi&lt;/p&gt;" }], meta: { total: 1 } },
    lever: [{ id: "x", text: "FDSE", hostedUrl: "h", categories: { location: "Dublin" }, descriptionPlain: "Build" }],
    ashby: { apiVersion: "1", jobs: [{ id: "a", title: "SWE", jobUrl: "u", isListed: true }, { id: "b", title: "Hidden", jobUrl: "u", isListed: false }] },
    recruitee: { offers: [{ id: 1, title: "Dev", careers_url: "u", country_code: "NL", status: "published" }, { id: 2, title: "Draft", careers_url: "u", status: "draft" }] },
  };
  it("matches fetchBoard for every board type", async () => {
    for (const kind of ["greenhouse", "lever", "ashby", "recruitee"] as const) {
      const whole = await fetchBoard(kind, "b", "B", async () => ({ ok: true, status: 200, json: async () => docs[kind] }));
      const streamed = await streamBoard(kind, "b", "B", async () => new Response(JSON.stringify(docs[kind])));
      expect(whole).toHaveLength(1);
      expect(await collect(streamed!)).toEqual(whole);
    }
  });
  it("returns null on 404 and throws on other errors", async () => {
    expect(await streamBoard("lever", "b", "B", async () => new Response("", { status: 404 }))).toBeNull();
    await expect(streamBoard("lever", "b", "B", async () => new Response("", { status: 500 }))).rejects.toThrow("HTTP 500");
  });
});

/** Just enough of the Supabase client for refreshAll: one US company with a board, and a record of writes. */
function fakeDb() {
  const upserts: number[] = [];
  let deactivated = 0;
  const query = (table: string) => {
    const rows = table === "companies" ? [{ id: "00000000-0000-0000-0000-000000000000", board_kind: "greenhouse", board_slug: "big", display_name: "Big", name: "Big" }] : [];
    const q: Record<string, unknown> = { then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(ok) };
    for (const m of ["select", "not", "order", "range", "in", "eq", "like", "lt"]) q[m] = () => q;
    q.upsert = async (r: unknown[]) => { upserts.push(r.length); return { error: null }; };
    q.update = () => { deactivated++; return q; };
    return q;
  };
  return { db: { from: query }, upserts, deactivated: () => deactivated };
}

describe("refreshAll", () => {
  const posting = async (i: number) => (await fetchBoard("greenhouse", "big", "Big", async () => ({ ok: true, status: 200, json: async () => ({ jobs: [{ id: i, title: "SWE", absolute_url: "u", location: { name: "London" } }] }) })))![0];
  it("saves a big board in batches while it is still downloading, then retires old postings", async () => {
    const { db, upserts, deactivated } = fakeDb();
    const one = await posting(1);
    let savedBeforeEnd = 0;
    const stream = async () => (async function* (): AsyncGenerator<NormalizedJob> { for (let i = 0; i < 250; i++) yield one; savedBeforeEnd = upserts.length; })();
    expect(await refreshAll(db, { stream })).toEqual({ boards: 1, jobs: 250, failed: 0 });
    expect(upserts).toEqual([100, 100, 50]);
    expect(savedBeforeEnd).toBe(2);
    expect(deactivated()).toBe(1);
  });
  it("never retires postings when the download breaks partway", async () => {
    const { db, deactivated } = fakeDb();
    const one = await posting(1);
    const stream = async () => (async function* (): AsyncGenerator<NormalizedJob> { yield one; throw new Error("cut short"); })();
    expect(await refreshAll(db, { stream })).toEqual({ boards: 1, jobs: 0, failed: 1 });
    expect(deactivated()).toBe(0);
  });
});
