import { describe, expect, test } from "bun:test";
import { estimateCarbs } from "../src/food.ts";

describe("food keywords", () => {
  test("counts, units and drink sugar levels", () => {
    expect(estimateCarbs("一碗白飯加珍奶半糖").items.map((i) => i.carbs)).toEqual([60, 56]);
    expect(estimateCarbs("水餃10顆").total).toBe(60);
    expect(estimateCarbs("十二顆水餃").total).toBe(72);
    expect(estimateCarbs("半個便當").total).toBe(45);
    expect(estimateCarbs("兩片吐司、無糖豆漿").total).toBe(32);
    expect(estimateCarbs("大碗牛肉麵").total).toBe(91);
  });

  test("longest keyword wins, direct grams, unknown words", () => {
    expect(estimateCarbs("滷肉飯").items[0]!.name).toBe("滷肉飯");
    expect(estimateCarbs("醣 45").total).toBe(45);
    expect(estimateCarbs("60g").total).toBe(60);
    const r = estimateCarbs("香蕉和佛跳牆");
    expect(r.total).toBe(25);
    expect(r.unknown).toEqual(["佛跳牆"]);
    expect(estimateCarbs("").items).toEqual([]);
  });
});
