import type { Attachment, Item } from "./domain.ts";
import type { CatalogCategory } from "./item-categories.ts";

// 目录行比背包行多带几个只读字段（LV / 品质 / 部位 / 使用职业），
// 用来在查找表格里直接展示，不再点进详情才能看到。
export type CatalogItem = Pick<Item, "id" | "name" | "expiration"> & {
  level?: number;
  rarity?: string;
  /** 装备部位或堆叠物分段；catalog 行里是原始 tag（weapon/coat/…）。 */
  category?: string;
  segment?: string;
  kind?: string;
  usableJob?: string;
  usableJobLabels?: string[];
};
export const catalogBatchSizes = [300, 500, 1000] as const;

/**
 * 物品查找的筛选条件。默认值一律表示「不过滤」：
 * `rarity` / `usableJob` 用 -1，等级用 0，其余用空。
 * ★ `usableJob` 的 -1（不过滤）和 -2（只筛无限制职业）是两回事，别混。
 */
export type CatalogFilters = {
  tags: string[];
  segments: string[];
  minLevel: number;
  maxLevel: number;
  rarity: number;
  usableJob: number;
  expiration: string;
};

export const emptyCatalogFilters: CatalogFilters = {
  tags: [], segments: [], minLevel: 0, maxLevel: 0, rarity: -1, usableJob: -1, expiration: "",
};

/** 把分类选择折进筛选条件（分类侧栏和筛选栏共用同一份请求）。 */
export function filtersForCategory(base: CatalogFilters, category: CatalogCategory): CatalogFilters {
  const next: CatalogFilters = { ...base, tags: [], segments: [] };
  if (!category) return next;
  if (category.kind === "equipment") {
    next.tags = "tag" in category ? [category.tag] : category.tags;
  } else {
    next.segments = "segment" in category ? [category.segment] : category.segments;
  }
  return next;
}

/** 判定「这份筛选是否等于默认值」，用于决定要不要显示重置按钮。 */
export function isDefaultFilters(f: CatalogFilters): boolean {
  return f.tags.length === 0 && f.segments.length === 0 && f.minLevel === 0 && f.maxLevel === 0
    && f.rarity === -1 && f.usableJob === -1 && f.expiration === "";
}

/** 参与游标失效判定：筛选一变，旧的 nextCursor 就不能再用。 */
export function catalogFilterKey(f: CatalogFilters): string {
  return [f.tags.join("|"), f.segments.join("|"), f.minLevel, f.maxLevel, f.rarity, f.usableJob, f.expiration]
    .join("\u0000");
}

/** 转成查询参数；空值不发，保持 URL 干净也便于日志排查。 */
export function catalogFilterParams(f: CatalogFilters): Record<string, string | number> {
  const params: Record<string, string | number> = {};
  if (f.tags.length) params.tag = f.tags.join("|");
  if (f.segments.length) params.segment = f.segments.join("|");
  if (f.minLevel > 0) params.minLevel = f.minLevel;
  if (f.maxLevel > 0) params.maxLevel = f.maxLevel;
  if (f.rarity >= 0) params.rarity = f.rarity;
  if (f.usableJob !== -1) params.usableJob = f.usableJob;
  if (f.expiration) params.expiration = f.expiration;
  return params;
}

export function appendAttachments(current: Attachment[], selected: CatalogItem[], count: number): Attachment[] {
  if (!Number.isInteger(count) || count < 1 || count > 99999) throw new Error("数量须为 1–99999 的整数");
  const result = new Map(current.map(item => [item.id, { ...item }]));
  for (const item of new Map(selected.map(item => [item.id, item])).values()) {
    const previous = result.get(item.id);
    const nextCount = (previous?.count || 0) + count;
    if (nextCount > 99999) throw new Error(`${item.name} 的附件总数量不能超过 99999`);
    result.set(item.id, { ...item, count: nextCount, enhance: previous?.enhance || 0,
      amplify: previous?.amplify || 0, forge: previous?.forge || 0 });
  }
  return [...result.values()];
}
