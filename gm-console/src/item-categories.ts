// 物品分类侧栏的模型：标签映射、分组顺序、按分类计数组装成可渲染的层级。
//
// 标签名与分组顺序沿用 S4A21 的 `wwwroot/js/give.js`（那份经过实物核对），
// 这样两边 GM 看到的中文名一致，运维不用重新学一套叫法。

/** 装备/堆叠物标签 → 中文名。未列出的标签原样显示，避免臆造翻译。 */
export const CATEGORY_LABELS: Record<string, string> = {
  // 装备部位
  weapon: "武器", coat: "上衣", shoulder: "头肩", pants: "下装", shoes: "鞋",
  waist: "腰带", amulet: "项链", wrist: "手镯", ring: "戒指",
  earring: "耳环", charm: "符咒", flag: "勋章",
  support: "辅助装备", "magic stone": "魔法石", "support weapon": "副武器",
  "title name": "称号", "name tag": "名称装饰卡",
  // 宠物与宠物装备
  creature: "宠物", "artifact red": "宠物装备·红", "artifact blue": "宠物装备·蓝",
  "artifact green": "宠物装备·绿",
  // 装扮部位
  "hat avatar": "帽子装扮", "hair avatar": "头发装扮", "face avatar": "脸部装扮",
  "coat avatar": "上衣装扮", "breast avatar": "胸部装扮", "waist avatar": "腰部装扮",
  "pants avatar": "下装装扮", "shoes avatar": "鞋装扮", "skin avatar": "皮肤装扮",
  "aurora avatar": "光环装扮", "weapon avatar": "武器装扮",
};

/** 装备侧栏分组：固定顺序，未列出的标签落到「其他」。 */
export const EQUIP_GROUPS: { title: string; tags: string[] }[] = [
  {
    title: "装备",
    tags: ["weapon", "coat", "shoulder", "pants", "shoes", "waist", "amulet", "wrist",
      "ring", "earring", "charm", "flag", "support", "magic stone", "support weapon",
      "title name", "name tag"],
  },
  {
    title: "宠物",
    tags: ["creature", "artifact red", "artifact blue", "artifact green"],
  },
  {
    title: "装扮",
    tags: ["hat avatar", "hair avatar", "face avatar", "coat avatar", "breast avatar",
      "waist avatar", "pants avatar", "shoes avatar", "skin avatar", "aurora avatar",
      "weapon avatar"],
  },
];

/** 堆叠物侧栏 = 背包入格同款分段，顺序与服务端一致。 */
export const STACK_SEGMENTS = ["消耗品", "材料", "任务品", "副职业材料", "徽章", "特殊材料"];

/** 一个可选中的分类。`null` 代表「全部」。 */
export type CatalogCategory =
  | null
  | { kind: "equipment"; tag: string }
  | { kind: "equipment"; tags: string[] }
  | { kind: "stackable"; segment: string }
  | { kind: "stackable"; segments: string[] };

export type CategoryEntry = {
  key: string;
  label: string;
  count: number | null;
  category: CatalogCategory;
  /** 鼠标悬浮显示原始标签，便于对照 PVF。 */
  title?: string;
};

export type CategoryGroup = {
  key: string;
  title: string;
  total: number;
  /** 点分组标题 = 选中该组全部部位。 */
  category: CatalogCategory;
  entries: CategoryEntry[];
};

export type ItemCategoryPayload = {
  ready?: boolean;
  equipment?: { tag: string; count: number }[];
  stackable?: { segment: string; count: number }[];
  jobs?: { value: number; label: string }[];
};

export function categoryLabel(tag: string): string {
  const normalized = String(tag || "").replace(/[[\]`]/g, "").replace(/_/g, " ").trim().toLowerCase();
  return CATEGORY_LABELS[normalized] || tag || "(无标签)";
}

export function sameCategory(left: CatalogCategory, right: CatalogCategory): boolean {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

/**
 * 把分类计数整理成侧栏层级：全部 → 装备/宠物/装扮 → 消耗品材料 → 其他。
 *
 * 只渲染计数 > 0 的条目：索引里没有的标签画出来只会是死链接。
 */
export function buildCategoryGroups(payload: ItemCategoryPayload | undefined): CategoryGroup[] {
  const equipCounts = new Map((payload?.equipment || []).map(c => [c.tag, c.count]));
  const segCounts = new Map((payload?.stackable || []).map(c => [c.segment, c.count]));
  const groups: CategoryGroup[] = [];
  const listed = new Set<string>();

  for (const group of EQUIP_GROUPS) {
    const entries: CategoryEntry[] = [];
    for (const tag of group.tags) {
      listed.add(tag);
      const count = equipCounts.get(tag);
      if (!count) continue;
      entries.push({ key: `equipment:${tag}`, label: categoryLabel(tag), count, title: tag, category: { kind: "equipment", tag } });
    }
    if (!entries.length) continue;
    groups.push({
      key: group.title,
      title: group.title,
      total: entries.reduce((sum, e) => sum + (e.count || 0), 0),
      category: { kind: "equipment", tags: group.tags.slice() },
      entries,
    });
  }

  const stackEntries: CategoryEntry[] = [];
  for (const segment of STACK_SEGMENTS) {
    const count = segCounts.get(segment);
    if (!count) continue;
    stackEntries.push({ key: `stackable:${segment}`, label: segment, count, title: "与背包入格分类同语义", category: { kind: "stackable", segment } });
  }
  if (stackEntries.length) {
    groups.push({
      key: "stackable",
      title: "消耗品 / 材料",
      total: stackEntries.reduce((sum, e) => sum + (e.count || 0), 0),
      category: { kind: "stackable", segments: STACK_SEGMENTS.slice() },
      entries: stackEntries,
    });
  }

  // 索引里存在但不在上面任何分组的装备标签，统一归到「其他」，按数量降序。
  const leftovers = (payload?.equipment || [])
    .filter(c => !listed.has(c.tag))
    .sort((a, b) => b.count - a.count);
  if (leftovers.length) {
    const entries: CategoryEntry[] = leftovers.map(c => ({
      key: `equipment:${c.tag}`,
      label: categoryLabel(c.tag),
      count: c.count,
      title: c.tag,
      category: { kind: "equipment", tag: c.tag },
    }));
    groups.push({
      key: "other",
      title: "其他",
      total: entries.reduce((sum, e) => sum + (e.count || 0), 0),
      category: { kind: "equipment", tags: leftovers.map(c => c.tag) },
      entries,
    });
  }

  return groups;
}

/** 侧栏「全部」那一行的数量：装备 + 堆叠物总数。 */
export function totalItemCount(payload: ItemCategoryPayload | undefined): number {
  const equipment = (payload?.equipment || []).reduce((sum, c) => sum + c.count, 0);
  const stackable = (payload?.stackable || []).reduce((sum, c) => sum + c.count, 0);
  return equipment + stackable;
}
