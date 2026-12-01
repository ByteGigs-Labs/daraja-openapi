import { describe, expect, it } from "vitest";
import { BoundedMap } from "../src/bounded-map.js";

describe("BoundedMap", () => {
  it("forgets the oldest entries past its limit", () => {
    const map = new BoundedMap<number, number>(3);
    for (let i = 0; i < 10; i++) map.set(i, i);
    expect([...map.keys()]).toEqual([7, 8, 9]);
    map.set(8, 80); // updating doesn't evict
    expect(map.size).toBe(3);
  });
});
