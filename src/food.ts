// Keyword lookup from a food description to grams of carbohydrate, for the demo
// tab only. The per-serving values are rough hand-written estimates.

interface Food {
  words: string[];
  carbs: number; // grams per serving
  unit: string;
  drink?: boolean; // 「無糖」「半糖」 apply
}

const FOODS: Food[] = [
  { words: ["便當"], carbs: 90, unit: "個" },
  { words: ["滷肉飯", "魯肉飯", "炒飯", "丼飯", "咖哩飯", "燴飯"], carbs: 80, unit: "份" },
  { words: ["白飯", "米飯", "糙米飯", "五穀飯", "飯"], carbs: 60, unit: "碗" },
  { words: ["飯糰"], carbs: 45, unit: "個" },
  { words: ["稀飯", "粥"], carbs: 30, unit: "碗" },
  { words: ["拉麵", "牛肉麵", "義大利麵", "烏龍麵", "陽春麵", "乾麵", "炒麵", "麵"], carbs: 70, unit: "碗" },
  { words: ["米粉", "冬粉", "粄條", "河粉"], carbs: 50, unit: "碗" },
  { words: ["水餃", "鍋貼", "煎餃"], carbs: 6, unit: "顆" },
  { words: ["小籠包"], carbs: 6, unit: "顆" },
  { words: ["蘿蔔糕"], carbs: 15, unit: "片" },
  { words: ["蛋餅"], carbs: 35, unit: "份" },
  { words: ["吐司", "土司"], carbs: 15, unit: "片" },
  { words: ["三明治"], carbs: 30, unit: "個" },
  { words: ["漢堡"], carbs: 35, unit: "個" },
  { words: ["麵包", "菠蘿麵包"], carbs: 35, unit: "個" },
  { words: ["饅頭"], carbs: 45, unit: "個" },
  { words: ["包子", "肉包"], carbs: 35, unit: "個" },
  { words: ["披薩", "比薩"], carbs: 30, unit: "片" },
  { words: ["薯條"], carbs: 40, unit: "份" },
  { words: ["雞排"], carbs: 25, unit: "片" },
  { words: ["地瓜", "番薯"], carbs: 35, unit: "條" },
  { words: ["玉米"], carbs: 30, unit: "根" },
  { words: ["馬鈴薯"], carbs: 30, unit: "顆" },
  { words: ["燕麥"], carbs: 30, unit: "碗" },
  { words: ["蛋糕"], carbs: 40, unit: "片" },
  { words: ["餅乾"], carbs: 20, unit: "份" },
  { words: ["巧克力"], carbs: 25, unit: "份" },
  { words: ["冰淇淋"], carbs: 25, unit: "球" },
  { words: ["豆花"], carbs: 35, unit: "碗" },
  { words: ["香蕉"], carbs: 25, unit: "根" },
  { words: ["蘋果"], carbs: 20, unit: "顆" },
  { words: ["芭樂"], carbs: 20, unit: "顆" },
  { words: ["橘子", "柳丁"], carbs: 15, unit: "顆" },
  { words: ["西瓜", "水果"], carbs: 20, unit: "份" },
  { words: ["珍珠奶茶", "珍奶"], carbs: 80, unit: "杯", drink: true },
  { words: ["奶茶"], carbs: 50, unit: "杯", drink: true },
  { words: ["紅茶", "綠茶", "冬瓜茶", "青茶"], carbs: 35, unit: "杯", drink: true },
  { words: ["可樂", "汽水"], carbs: 35, unit: "罐", drink: true },
  { words: ["果汁", "柳橙汁"], carbs: 30, unit: "杯", drink: true },
  { words: ["豆漿"], carbs: 20, unit: "杯", drink: true },
  { words: ["牛奶", "鮮奶"], carbs: 12, unit: "杯" },
  { words: ["拿鐵"], carbs: 15, unit: "杯" },
  { words: ["黑咖啡", "美式咖啡", "美式", "白開水", "開水", "無糖茶"], carbs: 0, unit: "杯" },
  { words: ["青菜", "蔬菜", "沙拉"], carbs: 8, unit: "份" },
  { words: ["雞腿", "雞胸", "牛排", "豬排", "魚", "豆腐", "雞蛋", "荷包蛋", "茶葉蛋", "滷蛋"], carbs: 3, unit: "份" },
];

const DIGITS: Record<string, number> = { 半: 0.5, 一: 1, 二: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const COUNT = /(\d+(?:\.\d+)?|[半一二兩三四五六七八九]?十[一二三四五六七八九]?|[半一二兩三四五六七八九])\s*(?:大|中|小)?\s*(?:碗|個|顆|片|杯|份|根|條|罐|瓶|球|塊|盒)?/;

function toNumber(text: string): number {
  if (/^\d/.test(text)) return Number(text);
  const ten = text.indexOf("十");
  if (ten < 0) return DIGITS[text]!;
  return (ten ? DIGITS[text[0]!]! : 1) * 10 + (DIGITS[text[ten + 1] ?? ""] ?? 0);
}

export interface FoodItem {
  name: string;
  count: number;
  unit: string;
  carbs: number; // grams for all servings
}

export interface FoodEstimate {
  items: FoodItem[];
  total: number;
  unknown: string[];
}

export function estimateCarbs(input: string): FoodEstimate {
  const items: FoodItem[] = [];
  const unknown: string[] = [];
  const words = FOODS.flatMap((food) => food.words.map((word) => ({ word, food }))).sort((a, b) => b.word.length - a.word.length);

  for (const part of input.slice(0, 200).split(/[,，、。;；+＋\n]|加上|還有|配上|加|和|跟|配/).map((s) => s.trim()).filter(Boolean)) {
    // 「醣 60」「60g」: the number is the answer.
    const direct = part.match(/^(?:醣類?|碳水)\s*(\d+(?:\.\d+)?)\s*(?:g|克)?$/i) ?? part.match(/^(\d+(?:\.\d+)?)\s*(?:g|克)(?:的?(?:醣類?|碳水))?$/i);
    if (direct) {
      items.push({ name: "直接輸入", count: 1, unit: "份", carbs: Math.round(Number(direct[1])) });
      continue;
    }
    const hit = words.find((w) => part.includes(w.word));
    if (!hit) {
      unknown.push(part);
      continue;
    }
    const rest = part.replace(hit.word, " ").replace(/[無半少微全正]糖|去冰|少冰|微冰/g, " "); // 「半糖」 is not half a cup
    const counted = rest.match(COUNT);
    const count = counted ? toNumber(counted[1]!) : 1;
    let each = hit.food.carbs;
    if (/大/.test(rest)) each *= 1.3;
    else if (/小/.test(rest)) each *= 0.7;
    if (hit.food.drink) {
      if (/無糖/.test(part)) each *= hit.word.includes("珍") ? 0.5 : 0.1;
      else if (/半糖|少糖|微糖/.test(part)) each *= 0.7;
    }
    items.push({ name: hit.word, count, unit: hit.food.unit, carbs: Math.round(each * count) });
  }

  return { items, total: items.reduce((sum, item) => sum + item.carbs, 0), unknown };
}
