import { useState, useEffect, useCallback } from "react";
import { LoaderCircle, PackageSearch, Save, RotateCcw } from "lucide-react";
import { useLive } from "../api/context";
import { Empty, Pill, type PageProps } from "../ui";

// 魔法封印编辑
//
//   GET  /api/v1/magic-seal/catalog
//   GET  /api/v1/characters/{id}/magic-seal/equipment/{slot}
//   POST /api/v1/characters/{id}/magic-seal-operations
//
// 等级 S/A/B/C 不在数据里：它由 value1/value2 的百分比落在
// [postfix grade modification] 哪个区间反推。选 S = 取该档上限百分比 × 上限值。

type SealOption = { id: number; name: string; graded: boolean };

type SealEntry = {
  index: number;
  type: number;
  name?: string;
  value1: number;
  value2: number;
  percent?: number;
  grade?: string;
  gradable?: boolean;
};

type SealState = {
  hasRandomOption: boolean;
  count: number;
  entries: SealEntry[];
  rarity: number;
  rarityName: string;
  level: number;
  itemId: number;
  grades: Record<string, [number, number]> | null;
  supported: boolean;
};

type Draft = { type: number; grade: string; value: string };

type SlotRow = { slot: number; itemId: string; name: string };

export function MagicSealPage({ character, notify }: Pick<PageProps, "character" | "notify">) {
  const live = useLive();
  const [options, setOptions] = useState<SealOption[]>([]);
  const [slots, setSlots] = useState<SlotRow[]>([]);
  const [slot, setSlot] = useState<number | null>(null);
  const [state, setState] = useState<SealState | null>(null);
  const [drafts, setDrafts] = useState<Draft[]>([
    { type: 0, grade: "S", value: "" },
    { type: 0, grade: "S", value: "" },
    { type: 0, grade: "S", value: "" },
  ]);
  const [count, setCount] = useState(1);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");

  const characterId = character?.id ?? "";

  // 属性表
  useEffect(() => {
    if (!live) return;
    void live.guard(async () => {
      const r = await live.magicSealCatalog();
      setOptions(r.options ?? []);
    });
  }, [live]);

  // 背包装备列表
  useEffect(() => {
    if (!live || !characterId) return;
    void live.guard(async () => {
      const rows = await live.magicSealSlots(characterId);
      setSlots(rows);
    });
  }, [live, characterId]);

  const load = useCallback(
    async (s: number) => {
      if (!live) return;
      setBusy(true);
      setMsg("");
      try {
        const d = (await live.magicSealState(characterId, "equipment", s)) as SealState;
        setState(d);
        setCount(d.count || 1);
        const next: Draft[] = [];
        for (let i = 0; i < 3; i++) {
          const e = d.entries.find((x) => x.index === i + 1);
          next.push({ type: e?.type ?? 0, grade: e?.grade || "S", value: String(e?.value1 ?? "") });
        }
        setDrafts(next);
      } catch (e) {
        setState(null);
        setMsg(String(e));
      } finally {
        setBusy(false);
      }
    },
    [live, characterId],
  );

  useEffect(() => {
    if (slot !== null) void load(slot);
  }, [slot, load]);

  const isGraded = (typeId: number) => options.find((o) => o.id === typeId)?.graded ?? true;

  const save = async () => {
    if (!live || slot === null || !state) return;
    setBusy(true);
    setMsg("");
    try {
      await live.magicSealSave(characterId, {
        container: "equipment",
        slot,
        count,
        options: drafts.slice(0, count).map((d) => ({
          type: d.type,
          grade: isGraded(d.type) ? d.grade : "",
          value: isGraded(d.type) ? 0 : Number(d.value || 0),
        })),
      });
      notify?.("魔法封印已保存");
      setMsg("已保存");
      await load(slot);
    } catch (e) {
      setMsg(String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!characterId) return <Empty title="请先选择角色" />;

  const grades = state?.grades ? ["S", "A", "B", "C"].filter((g) => g in state.grades!) : ["S", "A", "B", "C"];

  return (
    <div className="glass content-panel" style={{ padding: 16 }}>
      <h3 style={{ margin: "0 0 4px" }}>
        <PackageSearch size={16} style={{ verticalAlign: "-2px", marginRight: 6 }} />
        魔法封印
      </h3>
      <p style={{ margin: "0 0 14px", opacity: 0.7, fontSize: 13 }}>
        仅紫装 / 粉装可改。选 S 即取该档最高数值；无等级属性直接填数值。
      </p>

      <div style={{ marginBottom: 14 }}>
        <label style={{ fontSize: 13, opacity: 0.8 }}>背包装备</label>
        <select
          value={slot ?? ""}
          onChange={(e) => setSlot(e.target.value ? Number(e.target.value) : null)}
          style={{ display: "block", marginTop: 6, width: "100%", padding: 8 }}
        >
          <option value="">— 选择装备 —</option>
          {slots.map((s) => (
            <option key={s.slot} value={s.slot}>
              槽 {s.slot} · {s.name || s.itemId}
            </option>
          ))}
        </select>
      </div>

      {busy && (
        <div style={{ marginBottom: 10, opacity: 0.8, fontSize: 13 }}>
          <LoaderCircle size={14} /> 处理中…
        </div>
      )}

      {state && !state.supported && (
        <div style={{ padding: 12, background: "rgba(255,80,80,.12)", borderRadius: 8, marginBottom: 12, fontSize: 13 }}>
          这件装备没有魔法封印（需要紫装或粉装）。
        </div>
      )}

      {state && state.supported && (
        <>
          <div style={{ display: "flex", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
            <Pill>{state.rarityName}</Pill>
            <Pill>Lv {state.level}</Pill>
            <Pill>当前 {state.count} 条</Pill>
          </div>

          <div style={{ marginBottom: 12 }}>
            <label style={{ fontSize: 13, opacity: 0.8 }}>词条数量</label>
            <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
              {[1, 2, 3].map((n) => (
                <button key={n} className={count === n ? "primary" : ""} onClick={() => setCount(n)}>
                  {n} 条
                </button>
              ))}
            </div>
          </div>

          {Array.from({ length: count }).map((_, i) => (
            <div
              key={i}
              style={{ display: "grid", gridTemplateColumns: "1fr 120px", gap: 8, marginBottom: 8, alignItems: "center" }}
            >
              <select
                value={drafts[i]?.type ?? 0}
                onChange={(e) => {
                  const type = Number(e.target.value);
                  setDrafts((d) => d.map((x, k) => (k === i ? { ...x, type } : x)));
                }}
                style={{ padding: 8 }}
              >
                <option value={0}>— 属性 —</option>
                {options.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name}
                    {o.graded ? "" : "（无等级）"}
                  </option>
                ))}
              </select>

              {isGraded(drafts[i]?.type ?? 0) ? (
                <select
                  value={drafts[i]?.grade ?? "S"}
                  onChange={(e) =>
                    setDrafts((d) => d.map((x, k) => (k === i ? { ...x, grade: e.target.value } : x)))
                  }
                  style={{ padding: 8 }}
                >
                  {grades.map((g) => (
                    <option key={g} value={g}>
                      {g} 级
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="number"
                  placeholder="数值"
                  value={drafts[i]?.value ?? ""}
                  onChange={(e) =>
                    setDrafts((d) => d.map((x, k) => (k === i ? { ...x, value: e.target.value } : x)))
                  }
                  style={{ padding: 8 }}
                />
              )}
            </div>
          ))}

          <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
            <button className="primary" onClick={save} disabled={busy}>
              <Save size={14} /> 保存
            </button>
            <button onClick={() => slot !== null && load(slot)} disabled={busy}>
              <RotateCcw size={14} /> 重读
            </button>
          </div>
        </>
      )}

      {msg && <div style={{ marginTop: 12, fontSize: 13, opacity: 0.85 }}>{msg}</div>}
    </div>
  );
}