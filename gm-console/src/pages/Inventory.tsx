import { numberDraft, draftNumber } from "../numeric";
import { useEnterMotion } from "../motion";
import { useState, useEffect } from "react";
import {
  LoaderCircle,
  ArrowRightLeft,
  Sword,
  Package,
  SlidersHorizontal,
  ArrowDownUp,
  Trash2,
  RotateCcw,
  Save,
  ChevronRight,
  Shield,
  LockKeyhole,
  Check,
  Sparkles,
} from "lucide-react";
import { useLive } from "../api/context";
import { LoadMore } from "../api/controls";
import type { Item, InventoryTab } from "../domain";
import { bagTabs } from "../fixtures";
import {
  SearchField,
  Tabs,
  Field,
  Pill,
  Empty,
  CheckBox,
  toggle,
  number,
  type PageProps,
} from "../ui";

const rarityTone: Record<string, string> = {
  史诗: "gold",
  神器: "pink",
  稀有: "purple",
  传说: "orange",
  高级: "cyan",
};
// SEAL_BEGIN —— 魔法封印（random option）
// 后端契约（2026-11-23 修正版）：
//   GET  /api/v1/characters/{id}/magic-seal/{container}/{slot}
//   POST /api/v1/characters/{id}/magic-seal-operations  {container,slot,mode:"apply"|"open",count,options}
// 写入同时更新 raw_entry（0x77 行的 0x47–0x56）与 extra 镜像，游戏内才会生效。
type SealOption = { id: number; name: string; graded: boolean };
type SealCatalog = { options: SealOption[]; grades: Record<string, [number, number]>; maxCount: number };
type SealChoice = {
  type: number;
  name: string;
  fullValue: number;
  gradeless: boolean;
  grades: { grade: number; label: string; low: number; high: number }[];
};
type SealEntry = { type: number; grade: string; value: string };
type SealState = {
  count: number;
  entries: { index: number; type: number; grade?: string; gradeLabel?: string; value1?: number; value2?: number; percent?: number }[];
  grades?: Record<string, [number, number]>;
  choices?: SealChoice[];
  allChoices?: SealChoice[];
  sealed?: boolean;
  supported: boolean;
  source?: string;
  rawReason?: string;
  warning?: string;
};

const sealEmpty = (): SealEntry[] => [
  { type: 0, grade: "S", value: "" },
  { type: 0, grade: "S", value: "" },
  { type: 0, grade: "S", value: "" },
];

const sealDraftFrom = (st: SealState | null): SealEntry[] => {
  const base = sealEmpty();
  (st?.entries || []).forEach((e) => {
    if (e.index >= 1 && e.index <= 3)
      base[e.index - 1] = {
        type: e.type || 0,
        grade: e.gradeLabel || e.grade || "S",
        value: e.value1 === undefined ? "" : String(e.value1),
      };
  });
  return base;
};

function SealEditor({
  live,
  characterId,
  container,
  slot,
  catalog,
  state,
  count,
  entries,
  dirty,
  onChange,
  onSaved,
  onLoadAll,
}: {
  live: ReturnType<typeof useLive>;
  characterId: string;
  container: string;
  slot: number;
  catalog: SealCatalog | null;
  state: SealState | null;
  count: number;
  entries: SealEntry[];
  dirty: boolean;
  onChange: (count: number, entries: SealEntry[]) => void;
  onSaved: () => void;
  onLoadAll: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [msgError, setMsgError] = useState(false);
  // 该装备真实可用的属性（来自 PVF 属性组）；拉不到就退回全表。
  const choices = state?.choices?.length ? state.choices : null;
  // 全表模式：原生候选 + 其余（GM 强制指定，含防具专属的无等级属性）。
  const nativeChoices = choices ?? [];
  const extraChoices = (state?.allChoices ?? []).filter(
    (c) => !nativeChoices.some((n) => n.type === c.type),
  );
  const useAllPool = !!state?.allChoices?.length;
  const pickPool = (typeId: number): SealChoice | undefined =>
    nativeChoices.find((c) => c.type === typeId) ?? (state?.allChoices ?? []).find((c) => c.type === typeId);
  const graded = (typeId: number) => {
    const hit = pickPool(typeId);
    if (hit) return !hit.gradeless;
    if (choices) return !(choices.find((c) => c.type === typeId)?.gradeless ?? false);
    return catalog?.options.find((o) => o.id === typeId)?.graded ?? true;
  };
  const gradeLabels = (): string[] => {
    const fromState = state?.grades ? Object.keys(state.grades) : [];
    if (fromState.length) return ["S", "A", "B", "C"].filter((g) => fromState.includes(g));
    return ["S", "A", "B", "C"];
  };
  const rangeOf = (typeId: number, grade: string): [number, number] | null => {
    const choice = pickPool(typeId);
    if (!choice) {
      const r = state?.grades?.[grade];
      return r ? [r[0], r[1]] : null;
    }
    const hit = choice.grades.find((g) => g.label === grade);
    if (!hit) return null;
    // 负数属性的档位区间是倒挂的（-5 ~ -6），显示时统一成小 ~ 大
    return [Math.min(hit.low, hit.high), Math.max(hit.low, hit.high)];
  };

  async function submit(mode: "apply" | "open", openGrade?: string, openMax?: boolean) {
    if (!live || !characterId || !container) return;
    setBusy(true);
    setMsg("");
    setMsgError(false);
    try {
      const body: any = { container, slot, count: mode === "open" ? 3 : count, mode };
      if (mode === "open" && openGrade) body.grade = openGrade;
      if (mode === "open" && openMax) body.max = true;
      if (mode === "apply") {
        const picked = entries.slice(0, count).filter((e) => e.type > 0);
        if (picked.length !== count) throw new Error(`请为 ${count} 条都选择属性`);
        body.options = picked.map((e) => {
          const hasValue = String(e.value).trim() !== "";
          const parsed = hasValue ? Number(e.value) : 0;
          return {
            type: e.type,
            grade: graded(e.type) ? e.grade : "",
            // 留空 = 后端按档位区间随机；填了 = 精确值（分级属性只有落在该档区间内才采用）
            value: Number.isFinite(parsed) ? parsed : 0,
          };
        });
      }
      await live.magicSealSave(characterId, body);
      setMsgError(false);
      setMsg(mode === "open" ? "已随机开出三条，角色重新登录后生效" : "已保存，角色重新登录后生效");
      onSaved();
    } catch (e) {
      setMsgError(true);
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  // 全部拉满：每条都取「当前档位的上限」写进数值框，保存时按精确值落库。
  function fillMax() {
    const next = entries.map((e, index) => {
      if (index >= count || !e.type) return e;
      if (!graded(e.type)) {
        const hit = pickPool(e.type);
        const hi = hit?.grades?.[0]?.high;
        return hi === undefined ? e : { ...e, value: String(hi) };
      }
      // 拉满要取该档的「强端」：正数取大值、负数取更负（PVF 的 gradeHigh）
      const hit = pickPool(e.type)?.grades.find((g) => g.label === (e.grade || "S"));
      const r = rangeOf(e.type, e.grade || "S");
      const max = hit ? hit.high : r ? r[1] : undefined;
      return max === undefined ? e : { ...e, value: String(max) };
    });
    onChange(count, next);
    setMsgError(false);
    setMsg("已填入各档位上限，点「保存封印」落库");
  }

  return (
    <div className="form-section seal-section">
      <h3>
        <Sparkles size={15} />
        魔法封印
        <span className="pill neutral seal-state">
          {dirty ? "有未保存修改" : state?.source === "raw" ? "已写入实例行" : state?.source === "extra" ? "旧数据（未落行）" : "无词条"}
        </span>
      </h3>
      <p className="muted field-hint">
        仅紫装 / 粉装可改；档位按该属性上限的百分比划分（C 0–25 / B 25–50 / A 50–75 / S 75–100）。
        保存会直接改写物品实例行，角色需重新登录（或重开背包）才生效。
      </p>
      {state?.warning && <p className="inline-error">{state.warning}</p>}
      {state && !state.supported && (
        <p className="inline-error">该装备在 PVF 里没有魔法封印属性组（只有紫装 / 粉装的封印装备可改）。</p>
      )}
      <div className="seal-count">
        {[1, 2, 3].map((n) => (
          <button key={n} type="button" className={count === n ? "primary" : ""} onClick={() => onChange(n, entries)}>
            {n} 条
          </button>
        ))}
        <button type="button" disabled={busy || state?.supported === false} onClick={() => void submit("open")}>
          一键开三条
        </button>
        <button
          type="button"
          disabled={busy || state?.supported === false}
          title="随机属性，档位固定 S，数值取该档上限"
          onClick={() => void submit("open", "S", true)}
        >
          三条 S 满值
        </button>
        <button type="button" disabled={busy || state?.supported === false} onClick={fillMax}>
          全部拉满
        </button>
        {!useAllPool && (
          <button type="button" disabled={busy} onClick={onLoadAll}>
            载入全部属性
          </button>
        )}
      </div>
      {Array.from({ length: count }).map((_, i) => {
        const e = entries[i] ?? { type: 0, grade: "S", value: "" };
        const range = graded(e.type) ? rangeOf(e.type, e.grade) : null;
        return (
          <div className="seal-row" key={i}>
            <select
              value={e.type}
              onChange={(ev) => {
                const type = Number(ev.target.value);
                onChange(count, entries.map((x, k) => (k === i ? { ...x, type } : x)));
              }}
            >
              <option value={0}>— 属性 —</option>
              {nativeChoices.length > 0 && (
                <optgroup label="本装备可洗出">
                  {nativeChoices.map((c) => (
                    <option key={`n${c.type}`} value={c.type}>
                      {c.name}
                      {c.gradeless ? "（无等级）" : `（满值 ${c.fullValue}）`}
                    </option>
                  ))}
                </optgroup>
              )}
              {extraChoices.length > 0 && (
                <optgroup label={`全部属性 · 额外 ${extraChoices.length} 项`}>
                  {extraChoices.map((c) => (
                    <option key={`x${c.type}`} value={c.type}>
                      {c.name}
                      {c.gradeless ? "（无等级）" : `（满值 ${c.fullValue}）`}
                    </option>
                  ))}
                </optgroup>
              )}
              {!choices &&
                !useAllPool &&
                (catalog?.options ?? []).map((o) => (
                  <option key={`o${o.id}`} value={o.id}>
                    {o.name}
                    {o.graded ? "" : "（无等级）"}
                  </option>
                ))}
            </select>
            {graded(e.type) ? (
              <select
                value={e.grade}
                onChange={(ev) => onChange(count, entries.map((x, k) => (k === i ? { ...x, grade: ev.target.value } : x)))}
              >
                {gradeLabels().map((g) => (
                  <option key={g} value={g}>
                    {g} 级
                  </option>
                ))}
              </select>
            ) : (
              <span className="muted seal-range">无等级</span>
            )}
            <input
              type="number"
              title={range ? `留空=区间内随机（${range[0]} ~ ${range[1]}）` : "留空=按规则取值"}
              placeholder={range ? `≤${range[1]}` : "数值"}
              value={e.value}
              onChange={(ev) => onChange(count, entries.map((x, k) => (k === i ? { ...x, value: ev.target.value } : x)))}
            />
            <span className="muted seal-range">{range ? `${range[0]} ~ ${range[1]}` : "—"}</span>
          </div>
        );
      })}
      <div className="button-row">
        <button
          type="button"
          className="primary"
          disabled={busy || state?.supported === false}
          onClick={() => void submit("apply")}
        >
          <Save size={14} /> 保存封印
        </button>
        {busy && <LoaderCircle size={14} />}
      </div>
      {msg &&
        (msgError ? (
          <p className="inline-error" role="alert">
            {msg}
          </p>
        ) : (
          <p className="field-hint">{msg}</p>
        ))}
    </div>
  );
}
// SEAL_END

function ItemEditor({
  item,
  request,
  sealCatalog,
}: Pick<PageProps, "request"> & { item: Item; sealCatalog: SealCatalog | null }) {
  const live = useLive();
  const capability = item.remote?.options;
  const equipment = capability?.configuration?.equipment;
  const expiration = capability?.configuration?.expiration;
  const [expirationDays, setExpirationDays] = useState("");
  const [replacementId, setReplacementId] = useState(item.id);
  const equipmentFields = !live || !!equipment;
  const [draft, setDraft] = useState({
    count: numberDraft(item.count),
    enhance: numberDraft(item.enhance),
    amplify: numberDraft(item.amplify),
    forge: numberDraft(item.forge),
    bound: item.bound,
  });
  // 魔法封印：仅紫装/粉装可编辑
  const sealable = item.rarity === "稀有" || item.rarity === "神器";
  const [sealState, setSealState] = useState<SealState | null>(null);
  const [sealCount, setSealCount] = useState(1);
  const [sealEntries, setSealEntries] = useState<SealEntry[]>(sealEmpty);
  const [sealTouched, setSealTouched] = useState(false);
  useEffect(() => {
    if (!live || !sealable || !item.remote) return;
    let alive = true;
    void live.guard(async () => {
      try {
        const st = (await live.magicSealState(item.characterId, item.remote!.container, item.slot)) as SealState;
        if (!alive) return;
        setSealState(st);
        setSealCount(st.count || 1);
        setSealEntries(sealDraftFrom(st));
        setSealTouched(false);
      } catch {
        if (alive) setSealState(null);
      }
    });
    return () => {
      alive = false;
    };
  }, [live, sealable, item.key, item.slot, item.characterId, !!item.remote]);
  const changed =
    expirationDays !== "" ||
    Object.keys(draft).some(
      (k) =>
        !Object.is(
          draft[k as keyof typeof draft],
          k === "bound" ? item.bound : numberDraft(item[k as "count" | "enhance" | "amplify" | "forge"]),
        ),
    );
  const numeric = (
    key: "count" | "enhance" | "amplify" | "forge",
    label: string,
    max: number,
  ) => (
    <Field label={label}>
      <input
        type="number"
        min={key === "count" ? Number(capability?.quantity?.min ?? 1) : 0}
        max={max}
        disabled={
          !!live &&
          (key === "count"
            ? !capability?.quantity
            : key === "enhance"
              ? !equipment?.canUpgrade
              : key === "forge"
                ? !equipment?.canForge
                : !equipment?.canAmplify)
        }
        required
        value={draft[key]}
        onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
      />
    </Field>
  );
  return (
    <aside className="inspector glass">
      <div className="panel-heading">
        <span>物品详情</span>
        <span className="muted">槽位 {item.slot}</span>
      </div>
      <div className="item-overview">
        <span className={`item-icon large ${rarityTone[item.rarity] || ""}`}>
          {["武器", "辅助装备"].includes(item.category) ? (
            <Sword size={27} />
          ) : (
            <Package size={27} />
          )}
        </span>
        <div>
          <h2 className={`rarity-${item.rarity}`}>{item.name}</h2>
          <p>
            {item.category} · Lv.{item.level}
          </p>
        </div>
      </div>
      <div className="item-meta">
        <Pill tone={rarityTone[item.rarity]}>{item.rarity}</Pill>
        <span className="mono">ID {item.id}</span>
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          request({
            kind: "item",
            key: item.key,
            version: item.version,
            patch: { count: draftNumber(draft.count), enhance: draftNumber(draft.enhance), amplify: draftNumber(draft.amplify), forge: draftNumber(draft.forge), bound: draft.bound },
            ...(expirationDays !== ""
              ? { expirationDays: Number(expirationDays) }
              : {}),
          });
        }}
      >
        <div className="form-section">
          <h3>
            <SlidersHorizontal size={15} />
            属性配置
          </h3>
          <div className="field-grid">
            {numeric(
              "count",
              "数量",
              Number(capability?.quantity?.max || 99999),
            )}
            {equipmentFields && numeric("enhance", "强化等级", equipment?.maxUpgradeLevel ?? 31)}
            {equipmentFields && (live ? (
              <Field label="增幅属性">
                <select
                  value={draft.amplify}
                  onChange={(e) =>
                    setDraft({ ...draft, amplify: e.target.value })
                  }
                >
                  <option value="">— 无增幅 —</option>
                  {(equipment?.amplifyTypes || []).map((v: any) => (
                    <option key={v.value} value={v.value}>
                      {v.label}
                    </option>
                  ))}
                </select>
                {!equipment?.canAmplify && String(draft.amplify) !== "" && String(draft.amplify) !== "0" && (
                  <span className="muted field-hint">
                    强制转为增幅装备：数值按「初值 × (强化等级+1)」计算，保存后即生效
                  </span>
                )}
              </Field>
            ) : (
              numeric("amplify", "增幅等级", 31)
            ))}
            {equipmentFields && numeric("forge", "锻造等级", equipment?.maxForgingLevel ?? 8)}
          </div>
          {sealable && (
            <SealEditor
              live={live}
              characterId={item.characterId}
              container={item.remote?.container ?? ""}
              slot={item.slot}
              catalog={sealCatalog}
              state={sealState}
              count={sealCount}
              entries={sealEntries}
              dirty={sealTouched}
              onChange={(n, e) => {
                setSealTouched(true);
                setSealCount(n);
                setSealEntries(e);
              }}
              onLoadAll={() => {
                if (!live || !item.remote) return;
                void live.guard(async () => {
                  try {
                    const st = (await live.magicSealState(
                      item.characterId,
                      item.remote!.container,
                      item.slot,
                      true,
                    )) as SealState;
                    // 只并入候选，不动当前草稿
                    setSealState((prev) => (prev ? { ...prev, allChoices: st.allChoices, choices: st.choices ?? prev.choices } : st));
                  } catch {
                    /* 载入失败保持原样 */
                  }
                });
              }}
              onSaved={() => {
                setSealTouched(false);
                if (!live || !item.remote) return;
                void live.guard(async () => {
                  try {
                    const st = (await live.magicSealState(
                      item.characterId,
                      item.remote!.container,
                      item.slot,
                    )) as SealState;
                    setSealState(st);
                    setSealCount(st.count || 1);
                    setSealEntries(sealDraftFrom(st));
                  } catch {
                    /* 保存已成功，重读失败只影响面板显示 */
                  }
                });
                void live.inventory(item.tab);
              }}
            />
          )}
          {equipment?.canUpgrade && <p className="muted field-hint">强化可保存范围：0–{equipment.maxUpgradeLevel}</p>}
          {expiration?.canOverride && (
            <Field label="重新设置有效期（天）">
              <input
                type="number"
                min={1}
                max={expiration.maxDays}
                value={expirationDays}
                placeholder={`剩余 ${expiration.currentRemainingDays} 天`}
                onChange={(e) => setExpirationDays(e.target.value)}
              />
            </Field>
          )}
          <label className="checkline">
            <CheckBox
              label="绑定物品"
              disabled={!!live}
              checked={draft.bound}
              onChange={() => setDraft({ ...draft, bound: !draft.bound })}
            />
            <LockKeyhole size={14} />
            绑定角色
          </label>
        </div>
        <dl className="detail-list">
          <div>
            <dt>归属范围</dt>
            <dd>{item.tab === "account" ? "账号共享" : "当前角色"}</dd>
          </div>
          <div>
            <dt>有效期</dt>
            <dd>
              {item.remote?.expiresAt
                ? new Date(item.remote.expiresAt).toLocaleString("zh-CN")
                : "无期限"}
            </dd>
          </div>
          <div>
            <dt>物品状态</dt>
            <dd>
              <span
                className={
                  item.remote && !item.remote.known ? "" : "green-text"
                }
              >
                {item.remote && !item.remote.known ? "PVF 未收录" : "正常"}
              </span>
            </dd>
          </div>
        </dl>
        {capability?.item?.pet && (
          <dl className="detail-list">
            <div>
              <dt>宠物名称</dt>
              <dd>{capability.item.pet.name || item.name}</dd>
            </div>
            <div>
              <dt>宠物等级</dt>
              <dd>{capability.item.pet.level}</dd>
            </div>
            <div>
              <dt>宠物经验</dt>
              <dd>{number(capability.item.pet.experience)}</dd>
            </div>
            <div>
              <dt>饱食度</dt>
              <dd>{capability.item.pet.satiety}</dd>
            </div>
          </dl>
        )}
        {(capability?.item?.petLinkError ||
          capability?.item?.petArtifactLinkError) && (
          <p className="inline-error">
            {capability.item.petLinkError ||
              capability.item.petArtifactLinkError}
          </p>
        )}
        <div className="inspector-footer">
          <span className="change-note">
            {changed ? "有未保存的修改" : "选择物品，查看或调整属性"}
          </span>
          <div className="button-row">
            <button
              type="button"
              className="secondary"
              disabled={!changed}
              onClick={() => {
                setExpirationDays("");
                setDraft({
                  count: numberDraft(item.count),
                  enhance: numberDraft(item.enhance),
                  amplify: numberDraft(item.amplify),
                  forge: numberDraft(item.forge),
                  bound: item.bound,
                });
                setSealTouched(false);
                setSealCount(sealState?.count || 1);
                setSealEntries(sealDraftFrom(sealState));
              }}
            >
              <RotateCcw size={15} />
              重置
            </button>
            <button className="primary" disabled={!changed}>
              <Save size={15} />
              保存修改
            </button>
          </div>
        </div>
      </form>
      {capability?.canReplace && <form className="item-replacement" onSubmit={e => {e.preventDefault(); request({kind:"replace-item", key:item.key, version:item.version, itemId:replacementId.trim()});}}>
        <Field label="替换物品 ID" hint="同类替换，保留数量与实例属性">
          <input aria-label="替换物品 ID" inputMode="numeric" pattern="[1-9][0-9]*" required value={replacementId} onChange={e => setReplacementId(e.target.value)} />
        </Field>
        <button className="secondary" disabled={replacementId === item.id}><ArrowRightLeft size={15} />替换物品</button>
      </form>}
      <button type="button" className="danger-button delete-single" disabled={!!live && !capability?.canDelete} onClick={() => request({kind:"delete-items", keys:[item.key]})}><Trash2 size={15} />删除这件物品</button>
    </aside>
  );
}
export function Inventory({
  state,
  character,
  request,
  notify,
  go,
  sealMode,
}: PageProps & { sealMode?: boolean }) {
  const live = useLive();
  const [sealCatalog, setSealCatalog] = useState<SealCatalog | null>(null);
  useEffect(() => {
    if (!live) return;
    void live.guard(async () => {
      try {
        setSealCatalog((await live.magicSealCatalog()) as SealCatalog);
      } catch {
        /* 属性表拉不到就不显示封印区 */
      }
    });
  }, [live]);
  const [tab, setTab] = useState<InventoryTab>("bag"),
    [query, setQuery] = useState(""),
    [category, setCategory] = useState("全部"),
    [selected, setSelected] = useState(""),
    [checked, setChecked] = useState<string[]>([]),
    [reverse, setReverse] = useState(false);
  const all = state.items.filter(
    (i) =>
      i.tab === tab &&
      (tab === "account"
        ? i.accountId === character.accountId
        : i.characterId === character.id),
  );
  const categories = ["全部", ...new Set(all.map((i) => i.category))];
  // 与服务端搜索同一套规则：空白分词、顺序无关、每段都要命中。
  // 这里搜的是玩家背包，名字里同样可能记不全，别让本地过滤比服务端更严。
  const queryTokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  let rows = all.filter(
    (i) =>
      (category === "全部" || i.category === category) &&
      (queryTokens.length === 0 ||
        queryTokens.every((token) => `${i.name} ${i.id}`.toLowerCase().includes(token))),
  );
  // 魔法封印快捷入口：只保留紫装/粉装（有封印的装备）
  if (sealMode) rows = rows.filter((i) => i.rarity === "稀有" || i.rarity === "神器");
  if (reverse) rows = [...rows].reverse();
  const item = rows.find((i) => i.key === selected) || rows[0];
  useEffect(() => {
    if (live && item?.remote && !item.remote.options)
      void live.guard(() => live.item(item.key));
  }, [live, item?.key, !!item?.remote?.options]);
  useEffect(() => {
    if (live) void live.guard(() => live.inventory(tab));
    return () => live?.cancelScope("inventory");
  }, [live, character.id, tab]);
  const ids = rows.map((i) => i.key);
  const visibleChecked = checked.filter((id) => all.some((i) => i.key === id));
  function changeTab(v: InventoryTab) {
    setTab(v);
    setCategory("全部");
    setSelected("");
    setChecked([]);
    setQuery("");
  }
  const loading = !!state.api?.inventory.loading;
  const motion = useEnterMotion(tab);
  return (
    <>
      {sealMode && (
        <div className="seal-mode-banner">
          <Sparkles size={15} />
          <span>
            魔法封印视图：已筛出本页有封印的装备（紫装 / 粉装）。选中后在右侧「属性配置」里改词条。
          </span>
          <button type="button" className="secondary" onClick={() => go("inventory")}>
            打开完整背包
          </button>
        </div>
      )}
      <div className="section-tabs">
        <Tabs
          label="背包分类"
          items={bagTabs}
          value={tab}
          onChange={changeTab}
        />
      </div>
      <div ref={motion} className="inventory-layout">
        <section className="inventory-main">
          <div className="toolbar">
            <SearchField
              placeholder="搜索物品名称或 ID；可用空格分词，如「神之 胸」"
              value={query}
              onChange={setQuery}
            />
            <button className="danger-button" disabled={!visibleChecked.length || loading} onClick={() => request({kind:"delete-items", keys:visibleChecked})}><Trash2 size={15} />删除选中{visibleChecked.length ? `（${visibleChecked.length}）` : ""}</button>
            <button className="secondary" onClick={() => setReverse(!reverse)}>
              <ArrowDownUp size={15} />
              {reverse ? "槽位降序" : "槽位升序"}
            </button>
            <button
              className="icon-button"
              aria-label="刷新物品"
              title="刷新物品"
              onClick={() => {
                setChecked([]);
                if (live) void live.guard(() => live.inventory(tab));
                else notify("物品列表已刷新");
              }}
            >
              <RotateCcw size={16} />
            </button>
          </div>
          <div className="table-panel glass" aria-busy={loading}>
            <div className="table-filter">
              <div className="text-tabs">
                {categories.map((c) => (
                  <button
                    key={c}
                    className={category === c ? "active" : ""}
                    onClick={() => {
                      setCategory(c);
                      setChecked([]);
                    }}
                  >
                    {c}
                  </button>
                ))}
              </div>
              <span className="inventory-read-state">{loading ? <><LoaderCircle size={15} className="is-spinning" />正在读取物品</> : `${rows.length} 件物品`}</span>
            </div>
            <div className="table-scroll">
              <table className="inventory-table">
                <thead>
                  <tr>
                    <th className="check-cell">
                      <CheckBox
                        label="全选当前物品"
                        checked={
                          ids.length > 0 &&
                          ids.every((id) => checked.includes(id))
                        }
                        onChange={() =>
                          setChecked(
                            ids.every((id) => checked.includes(id)) ? [] : ids,
                          )
                        }
                      />
                    </th>
                    <th>物品</th>
                    <th>品质</th>
                    <th>数量</th>
                    <th>强化 / 增幅</th>
                    <th className="end">槽位</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((i) => (
                    <tr
                      key={i.key}
                      className={item?.key === i.key ? "selected" : ""}
                      onClick={() => setSelected(i.key)}
                    >
                      <td onClick={(e) => e.stopPropagation()}>
                        <CheckBox
                          label={`选择 ${i.name}`}
                          checked={checked.includes(i.key)}
                          onChange={() => setChecked(toggle(checked, i.key))}
                        />
                      </td>
                      <td>
                        <button
                          className="item-link"
                          onClick={() => setSelected(i.key)}
                        >
                          <span
                            className={`item-icon ${rarityTone[i.rarity] || ""}`}
                          >
                            {i.category === "武器" ? (
                              <Sword size={19} />
                            ) : i.category === "防具" ? (
                              <Shield size={19} />
                            ) : (
                              <Package size={19} />
                            )}
                          </span>
                          <span>
                            <strong className={`rarity-${i.rarity}`}>
                              {i.name}
                            </strong>
                            <small>
                              {i.id} <span>· {i.category}</span>
                            </small>
                          </span>
                        </button>
                      </td>
                      <td>
                        <span className={`rarity-${i.rarity}`}>{i.rarity}</span>
                      </td>
                      <td className="numeric">{number(i.count)}</td>
                      <td>
                        {i.enhance ? (
                          <span className="cyan-text">+{i.enhance}</span>
                        ) : i.amplify ? (
                          <span className="purple-text">增幅 +{i.amplify}</span>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td className="end muted">
                        {i.slot}
                        <ChevronRight size={13} className="row-arrow" />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!rows.length && (loading ? <div className="inventory-loading" role="status"><LoaderCircle size={28} className="is-spinning" /><span>正在读取物品</span></div> : <Empty title="没有找到物品" detail="调整关键词或切换分类" />)}
            <div className="table-footer">
              <span>
                {visibleChecked.length ? (
                  <>
                    <Check size={14} />
                    已选择 {visibleChecked.length} 件
                  </>
                ) : (
                  `${bagTabs.find((t) => t.id === tab)?.label} · ${rows.length} 件物品`
                )}
              </span>
              {visibleChecked.length > 0 ? (
                <button
                  className="danger-button"
                  onClick={() =>
                    request({ kind: "delete-items", keys: visibleChecked })
                  }
                >
                  <Trash2 size={14} />
                  删除选中
                </button>
              ) : (
                <span className="muted">点击物品查看详情</span>
              )}
            </div>
          </div>
        </section>
        {item ? (
          <ItemEditor
            key={`${item.key}-${item.version}`}
            item={item}
            request={request}
            sealCatalog={sealCatalog}
          />
        ) : (
          <aside className="inspector glass">
            <Empty title={loading ? "正在读取物品详情" : "选择一件物品"} />
          </aside>
        )}
      </div>
      <LoadMore
        show={!!state.api && Object.keys(state.api.inventory.next).length > 0}
        onClick={() => void live?.guard(() => live.inventory(tab, true))}
      />
    </>
  );
}
