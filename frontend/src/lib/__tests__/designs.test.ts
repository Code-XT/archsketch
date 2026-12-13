import { describe, expect, it } from "vitest";
import { presetById } from "@/engine/presets";
import {
  createDesign,
  DESIGNS_KEY,
  MAX_DESIGNS,
  readDesigns,
  removeDesign,
  uniqueName,
  untitledName,
  upsertDesign,
  writeDesigns,
  type SavedDesign,
  type StorageLike,
} from "../designs";

function memoryStorage(initial: Record<string, string> = {}): StorageLike & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => {
      data[k] = v;
    },
    removeItem: (k) => {
      delete data[k];
    },
  };
}

const graph = () => presetById("monolith")!.graph();

describe("saved designs", () => {
  it("round-trips through storage, newest first", () => {
    const s = memoryStorage();
    const a = createDesign([], "Alpha", graph(), 1000);
    const b = createDesign([a], "Beta", { nodes: [], edges: [] }, 2000);
    expect(writeDesigns(s, [a, b])).toBe(true);
    const back = readDesigns(s);
    expect(back.map((d) => d.name)).toEqual(["Beta", "Alpha"]);
    expect(back[1].graph).toEqual(JSON.parse(JSON.stringify(a.graph)));
  });

  it("returns an empty list for missing or corrupt storage", () => {
    expect(readDesigns(memoryStorage())).toEqual([]);
    expect(readDesigns(memoryStorage({ [DESIGNS_KEY]: "{not json" }))).toEqual([]);
    expect(readDesigns(memoryStorage({ [DESIGNS_KEY]: '{"a":1}' }))).toEqual([]);
  });

  it("drops invalid entries but keeps valid ones", () => {
    const good = createDesign([], "Good", graph(), 5);
    const entries = [
      good,
      { id: "../evil", name: "x", graph: graph(), updatedAt: 1 },
      { id: "d-abcdef12", name: "Bad graph", graph: { nodes: [{ id: "x", kind: "mainframe" }], edges: [] } },
      { id: good.id, name: "Duplicate id", graph: graph() },
      "nonsense",
    ];
    const list = readDesigns(memoryStorage({ [DESIGNS_KEY]: JSON.stringify(entries) }));
    expect(list.map((d) => d.name)).toEqual(["Good"]);
  });

  it("cleans names and caps the number of designs", () => {
    const many: SavedDesign[] = Array.from({ length: MAX_DESIGNS + 20 }, (_, i) => ({
      ...createDesign([], `D${i}`, { nodes: [], edges: [] }, i),
      name: i === 0 ? "\u0000  " : `D${i}`,
    }));
    const s = memoryStorage();
    writeDesigns(s, many);
    const back = readDesigns(s);
    expect(back).toHaveLength(MAX_DESIGNS);
    expect(back.find((d) => d.id === many[0].id)!.name).toBe("Untitled design");
  });

  it("reports storage failures instead of throwing", () => {
    const s = memoryStorage();
    s.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    expect(writeDesigns(s, [createDesign([], "A", graph())])).toBe(false);
  });

  it("picks the lowest free untitled number and de-duplicates names", () => {
    const a = createDesign([], "Untitled design 1", graph());
    const c = createDesign([a], "Untitled design 3", graph());
    expect(untitledName([a, c])).toBe("Untitled design 2");
    expect(uniqueName([a], "Untitled design 1")).toBe("Untitled design 1 (2)");
    expect(createDesign([a], "Untitled design 1", graph()).name).toBe("Untitled design 1 (2)");
  });

  it("upserts and removes by id", () => {
    const a = createDesign([], "A", graph(), 1);
    const b = createDesign([a], "B", graph(), 2);
    let list = upsertDesign([], a);
    list = upsertDesign(list, b);
    list = upsertDesign(list, { ...a, name: "A2", updatedAt: 3 });
    expect(list.map((d) => d.name)).toEqual(["A2", "B"]);
    expect(removeDesign(list, b.id).map((d) => d.name)).toEqual(["A2"]);
  });
});
