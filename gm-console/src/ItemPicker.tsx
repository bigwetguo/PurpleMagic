import { useEffect, useState, useMemo } from "react";
import { Search, Plus, LoaderCircle, Check, RotateCcw, ChevronDown, ChevronRight } from "lucide-react";
import { useLive } from "./api/context";
import type { LiveData } from "./api/model";
import { catalog as demoCatalog } from "./fixtures";
import { itemExpirationLabel } from "./item-expiration";
import {
  catalogBatchSizes,
  catalogFilterKey,
  emptyCatalogFilters,
  filtersForCategory,
  isDefaultFilters,
  type CatalogFilters,
  type CatalogItem,
} from "./item-picker";
import {
  buildCategoryGroups,
  categoryLabel,
  sameCategory,
  totalItemCount,
  type CatalogCategory,
  type ItemCategoryPayload,
} from "./item-categories";
import type { Attachment } from "./domain";
import { RARITY_OPTIONS } from "./rarity";
import { CheckBox, Field } from "./ui";
import "./item-picker.css";

const EXPIRATION_OPTIONS = [
  { value: "", label: "全部期限" },
  { value: "limited", label: "有期限" },
  { value: "none", label: "无期限" },
  { value: "relative", label: "按天数" },
  { value: "absolute", label: "固定到期" },
  { value: "expired", label: "已过期" },
];

export function ItemPicker({ api, multiple = false, inline = false, selectedId, addedIds = [], addedItems = [], onChoose }: {
  api?: LiveData; multiple?: boolean; selectedId?: string; addedIds?: string[];
  /** 已加入附件/发放的物品；只用于右侧「已添加」清单展示。 */
  addedItems?: Attachment[];
  /** 就地嵌在表单里（福利页）：不显示「已添加」栏，边框更轻，占满父容器宽度。 */
  inline?: boolean;
  onChoose: (items: CatalogItem[], count: number) => void;
}) {
  const live = useLive();
  const [query, setQuery] = useState("");
  const [size, setSize] = useState(300);
  const [count, setCount] = useState(1);
  const [selected, setSelected] = useState<CatalogItem[]>([]);
  const [error, setError] = useState("");
  const [category, setCategory] = useState<CatalogCategory>(null);
  const [filters, setFilters] = useState<CatalogFilters>(emptyCatalogFilters);
  // 本地分页：一次只播 30 行，滚动交给浏览器，不在面板里套第二层滚动条。
  const [page, setPage] = useState(1);
  // 分类栏按大类折叠：默认全部展开，点大标题收起该组。
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  // 分类选择折进筛选条件，两者共用同一份请求参数。
  const effective = useMemo(() => filtersForCategory(filters, category), [filters, category]);
  const filterKey = useMemo(() => catalogFilterKey(effective), [effective]);

  const categories = api?.resources.itemCategories as ItemCategoryPayload | undefined;
  const groups = useMemo(() => buildCategoryGroups(categories), [categories]);
  const jobs = categories?.jobs || [];

  useEffect(() => {
    if (!live) return;
    void live.guard(() => live.itemCategories());
  }, [live]);

  useEffect(() => { setPage(1); }, [query, size, filterKey]);
  useEffect(() => {
    if (!live) return;
    const timer = setTimeout(() => void live.guard(() => live.catalog(query.trim(), false, size, effective)), 250);
    return () => { clearTimeout(timer); live.cancelScope("catalog"); };
  }, [live, query, size, effective]);

  const currentQuery = !live || (api?.catalogQuery === query.trim() && api?.catalogFilterKey === filterKey);
  // 演示模式的本地过滤要和服务端同一套规则（空白分词、顺序无关），
  // 否则演示里搜「神之 胸」搜不到，会让人以为线上也是这样。
  const demoRows = (() => {
    const trimmed = query.trim();
    if (!trimmed) return demoCatalog;
    if (/^\d+$/.test(trimmed)) return demoCatalog.filter(i => i.id.includes(trimmed));
    const tokens = trimmed.toLowerCase().split(/\s+/).filter(Boolean);
    return demoCatalog.filter(i => {
      const name = i.name.toLowerCase();
      return tokens.every(token => name.includes(token));
    });
  })();
  const rows: CatalogItem[] = live ? (currentQuery ? api?.catalog || [] : []) : demoRows;
  const loading = !!live && (!currentQuery || !!api?.catalogLoading);
  const validCount = Number.isInteger(count) && count > 0 && count <= 99999;
  const selectedIds = useMemo(() => new Set(selected.map(i => i.id)), [selected]);
  const added = useMemo(() => new Set(addedIds), [addedIds]);
  const allSelected = rows.length > 0 && rows.every(i => selectedIds.has(i.id));
  const dirty = category !== null || !isDefaultFilters(filters);

  /** 使用职业：优先用后端给的中文标签数组，退回原始值，最后才是「无限制」。 */
  function catalogJobLabel(item: CatalogItem): string {
    const labels = (item.usableJobLabels || []).filter(Boolean);
    if (labels.length) return labels.join(" / ");
    const raw = (item.usableJob || "").replace(/[[\]`]/g, "").trim();
    if (!raw || raw.toLowerCase() === "all") return "无限制";
    return raw;
  }
  function toggleGroup(key: string) {
    setCollapsed(old => {
      const next = new Set(old);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }
  function patchFilters(patch: Partial<CatalogFilters>) { setFilters(old => ({ ...old, ...patch })); }
  function resetAll() { setCategory(null); setFilters(emptyCatalogFilters); }
  function choose(items: CatalogItem[]) {
    if (!items.length || (multiple && !validCount)) return;
    try { onChoose(items, multiple ? count : 1); setError(""); setSelected(s => s.filter(i => !items.some(x => x.id === i.id))); }
    catch (e) { setError((e as Error).message); }
  }

  // 本地分页：每页 20 行（对齐 S4A21 的密度），几百行不进 DOM，页面滚动交给浏览器。
  const PAGE_SIZE = 20;
  const pageCount = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const safePage = Math.min(Math.max(page, 1), pageCount);
  const pageRows = rows.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  return <section className={`glass content-panel item-picker${inline ? " item-picker-inline" : ""}`} aria-label="物品查找"
    // 嵌在表单里时（福利页），在搜索框/等级框按 Enter 会被浏览器当成提交整张表单，
    // 这里拦掉，按钮上的 Enter 仍然照常触发。
    onKeyDown={(e) => { if (e.key === "Enter" && (e.target as HTMLElement).tagName !== "BUTTON") e.preventDefault(); }}>
    <div className="panel-heading">
      <h3>查找物品</h3>
      <span className="item-picker-spinner" role="status" aria-label={loading ? "正在查找物品" : "查找完成"}>{loading && <LoaderCircle size={17} className="is-spinning" />}</span>
    </div>

    <div className="item-picker-body">
      <nav className="item-picker-rail" aria-label="物品分类">
        <button type="button" className={`item-picker-cat${category === null ? " active" : ""}`} onClick={() => setCategory(null)}>
          <span>全部</span>
          <em>{live ? totalItemCount(categories) : demoCatalog.length}</em>
        </button>
        {groups.map(group => {
          const folded = collapsed.has(group.key);
          return <div className="item-picker-cat-group" key={group.key}>
          <button
            type="button"
            className={`item-picker-cat item-picker-cat-head${sameCategory(category, group.category) ? " active" : ""}`}
            aria-expanded={!folded}
            title={`${folded ? "展开" : "收起"}「${group.title}」（${group.total} 件）`}
            onClick={() => toggleGroup(group.key)}
          >
            {folded ? <ChevronRight size={13} className="item-picker-cat-caret" /> : <ChevronDown size={13} className="item-picker-cat-caret" />}
            <span>{group.title}</span>
            <em>{group.total}</em>
          </button>
          {!folded && group.entries.map(entry => <button
            type="button"
            key={entry.key}
            className={`item-picker-cat item-picker-cat-leaf${sameCategory(category, entry.category) ? " active" : ""}`}
            title={entry.title}
            onClick={() => setCategory(entry.category)}
          >
            <span>{entry.label}</span>
            <em>{entry.count ?? 0}</em>
          </button>)}
        </div>;
        })}
        {live && !groups.length && <p className="item-picker-rail-hint">分类索引构建中…</p>}
      </nav>

      <div className="item-picker-main">
        <div className="item-picker-search"><Search size={17} /><input aria-label="模糊搜索物品名称或 ID" placeholder="输入部分名称或完整 ID；可用空格分词，如「神之 胸」" value={query} onChange={e => setQuery(e.target.value)} /></div>

        <div className="item-picker-filters">
          <label className="item-picker-range" aria-label="等级范围">
            <span>Lv</span>
            <input aria-label="最低等级" type="number" min={0} max={200} placeholder="最低" value={filters.minLevel || ""} onChange={e => patchFilters({ minLevel: Math.max(0, Math.min(200, Number(e.target.value) || 0)) })} />
            <span className="item-picker-range-sep">-</span>
            <input aria-label="最高等级" type="number" min={0} max={200} placeholder="最高" value={filters.maxLevel || ""} onChange={e => patchFilters({ maxLevel: Math.max(0, Math.min(200, Number(e.target.value) || 0)) })} />
          </label>
          <select aria-label="品质筛选" value={filters.rarity} onChange={e => patchFilters({ rarity: Number(e.target.value) })}>
            {RARITY_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
          <select aria-label="期限筛选" value={filters.expiration} onChange={e => patchFilters({ expiration: e.target.value })}>
            {EXPIRATION_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
          <select aria-label="使用职业筛选" value={filters.usableJob} onChange={e => patchFilters({ usableJob: Number(e.target.value) })}>
            <option value={-1}>全部职业</option>
            <option value={-2}>无限制</option>
            {jobs.map(job => <option key={job.value} value={Number(job.value)}>{job.label}</option>)}
          </select>
          {dirty && <button type="button" className="text-button item-picker-reset" onClick={resetAll}><RotateCcw size={13} />重置</button>}
        </div>

        <div className="item-picker-toolbar">
          <span className="muted">{live ? `匹配 ${currentQuery ? api?.catalogTotal || 0 : 0} 条 · 本页 ${pageRows.length} 条` : `${rows.length} 条物品`}</span>
          {multiple && <span className="item-picker-selected">已选 {selected.length} 种{selected.length > 0 && <button type="button" className="text-button" onClick={() => setSelected([])}>清空</button>}</span>}
          <label>每批 <select aria-label="每批查询数量" value={size} onChange={e => setSize(Number(e.target.value))}>{catalogBatchSizes.map(n => <option key={n} value={n}>{n}</option>)}</select></label>
        </div>

        <div className="item-picker-results" aria-busy={loading}>
          <table className="item-picker-table">
            <thead>
              <tr>
                {multiple && <th className="item-picker-check-cell"><CheckBox label="全选当前结果" checked={allSelected} onChange={() => setSelected(old => allSelected ? old.filter(i => !rows.some(r => r.id === i.id)) : [...new Map([...old, ...rows].map(i => [i.id, i])).values()])} /></th>}
                <th className="item-picker-id-cell">ID</th>
                <th>名称</th>
                <th className="item-picker-lv-cell">LV</th>
                <th className="item-picker-rarity-cell">品质</th>
                <th className="item-picker-type-cell">类型</th>
                <th className="item-picker-job-cell">使用职业</th>
                <th className="item-picker-exp-cell">期限</th>
                <th className="item-picker-action-cell">操作</th>
              </tr>
            </thead>
            <tbody>
              {pageRows.map(item => <tr key={item.id}>
                {multiple && <td className="item-picker-check-cell"><CheckBox label={`选择 ${item.name} ID ${item.id}`} checked={selectedIds.has(item.id)} onChange={() => setSelected(old => old.some(i => i.id === item.id) ? old.filter(i => i.id !== item.id) : [...old, item])} /></td>}
                <td className="item-picker-id-cell">{item.id}</td>
                <td className="item-picker-name-cell">{item.name}</td>
                <td className="item-picker-lv-cell">{item.level ? item.level : "-"}</td>
                <td className="item-picker-rarity-cell">{item.rarity || "-"}</td>
                <td className="item-picker-type-cell">{item.category ? categoryLabel(item.category) : (item.segment || "-")}</td>
                <td className="item-picker-job-cell">{catalogJobLabel(item)}</td>
                <td className="item-picker-exp-cell">{itemExpirationLabel(item.expiration)}</td>
                <td className="item-picker-action-cell">
                  <button type="button" className="secondary item-picker-use" disabled={multiple && !validCount} aria-label={`${multiple ? "加入附件" : "选用"} ${item.name} ID ${item.id}`} onClick={() => choose([item])}>
                    {(!multiple && selectedId === item.id) || added.has(item.id) ? <Check size={14} /> : <Plus size={14} />}{multiple ? "添加" : selectedId === item.id ? "已选" : "选用"}
                  </button>
                </td>
              </tr>)}
            </tbody>
          </table>
          {!pageRows.length && <div className="item-picker-empty">{loading ? "" : "没有匹配的物品，试试换分类、放宽筛选或搜索其他文字"}</div>}
        </div>

        <div className="item-picker-pagination">
          <button type="button" className="secondary" disabled={safePage <= 1} onClick={() => setPage(safePage - 1)}>上一页</button>
          <span className="muted">第 {safePage} / {pageCount} 页</span>
          <button type="button" className="secondary" disabled={safePage >= pageCount} onClick={() => setPage(safePage + 1)}>下一页</button>
          {live && <button type="button" className="secondary" disabled={loading || !api?.catalogNext} onClick={() => void live.guard(() => live.catalog(query.trim(), true, size, effective))}>{api?.catalogNext ? (loading ? "加载中…" : `再加载 ${size} 条`) : "已加载全部"}</button>}
        </div>
      </div>

      {!inline && <aside className="item-picker-added" aria-label="已添加的物品">
        <div className="item-picker-added-head">
          <strong>已添加</strong>
          <em>{addedItems.length} 种</em>
        </div>
        {addedItems.length ? <ul>
          {addedItems.map(item => <li key={item.id}>
            <div className="item-picker-added-info">
              <strong>{item.name}</strong>
              <small>ID {item.id}</small>
            </div>
            <em>×{item.count}</em>
          </li>)}
        </ul> : <p className="item-picker-added-empty">还没有添加物品</p>}
      </aside>}
    </div>

    {multiple && <div className="item-picker-actions"><Field label="每种添加数量"><input aria-label="每种添加数量" type="number" min={1} max={99999} step={1} value={count} onChange={e => setCount(Number(e.target.value))} /></Field><button type="button" className="primary" disabled={!selected.length || !validCount} onClick={() => choose(selected)}><Plus size={16} />加入 {selected.length} 种附件</button></div>}
    {error && <p role="alert" className="inline-error">{error}</p>}
  </section>;
}
