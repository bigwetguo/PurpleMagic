import { useState, useEffect, Fragment } from "react";
import { useLive } from "../api/context";
import { segment } from "../api/http";
import { ItemPicker } from "../ItemPicker";
import type { CatalogItem } from "../item-picker";
import { LoadMore, TaskDetail } from "../api/controls";
import { Gift, Minus, Pause, Play, Plus, Search, Trash2 } from "lucide-react";
import { Field, CheckBox, Pill, number, type PageProps } from "../ui";
import { BenefitReconciliation } from "../api/BenefitReconciliation";
import type { BenefitAudience } from "../domain";

type RewardKind = "gold" | "cera" | "item";
type RewardRow = { key: string; kind: RewardKind; itemId: string; name: string; count: number };

let rowSeed = 0;
const nextKey = () => `reward-${++rowSeed}`;

const audienceLabel: Record<BenefitAudience, string> = {
  all: "现有及新建账号/角色",
  existing: "仅现有账号/角色",
  new: "仅新建账号/角色",
};

export function BenefitsPage({ state, request }: PageProps) {
  const live = useLive();
  const [campaignId, setCampaignId] = useState("");
  useEffect(() => {
    if (!live) return;
    void live.guard(() => live.benefits());
    return () => live.cancelScope("benefits");
  }, [live]);
  const [create, setCreate] = useState(false),
    [name, setName] = useState("冒险启程福利"),
    [enabled, setEnabled] = useState(true);
  const [audience, setAudience] = useState<BenefitAudience>("all");
  const [grantScope, setGrantScope] = useState<"character" | "account">("character");
  const [rows, setRows] = useState<RewardRow[]>(() => [
    { key: nextKey(), kind: "gold", itemId: "", name: "", count: 2000000 },
  ]);
  const [pickingKey, setPickingKey] = useState("");

  const goldRow = rows.find((r) => r.kind === "gold");
  const ceraRow = rows.find((r) => r.kind === "cera");
  const itemRows = rows.filter((r) => r.kind === "item");
  const hasCera = !!ceraRow;
  const scope = hasCera ? "account" : grantScope;

  useEffect(() => {
    if (hasCera) setGrantScope("account");
  }, [hasCera]);

  const addRow = (kind: RewardKind) => {
    if (kind !== "item" && rows.some((r) => r.kind === kind)) return;
    if (kind === "item" && itemRows.length >= 5) return;
    const row: RewardRow = {
      key: nextKey(),
      kind,
      itemId: "",
      name: "",
      count: kind === "gold" ? 2000000 : kind === "cera" ? 1000 : 1,
    };
    setRows((prev) => [...prev, row]);
    if (kind === "item") setPickingKey(row.key);
  };
  const patchRow = (key: string, patch: Partial<RewardRow>) =>
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const removeRow = (key: string) => {
    setRows((prev) => prev.filter((r) => r.key !== key));
    if (pickingKey === key) setPickingKey("");
  };
  const badItem = itemRows.find((r) => !/^[1-9]\d*$/.test(r.itemId.trim()));

  /** 手输 ID 时顺手核对一次名称，省掉「先点选择再搜」这一步；失败就保持「未核对」。 */
  const resolveName = async (key: string, itemId: string) => {
    const id = itemId.trim();
    if (!live || !/^[1-9]\d*$/.test(id)) return;
    try {
      const { data } = await live.http.get(`/api/v1/items/${segment(id)}/grant-options`);
      if (!data?.name) return;
      setRows((prev) => prev.map((r) => (r.key === key && r.itemId.trim() === id && !r.name ? { ...r, name: data.name } : r)));
    } catch {
      // 目录里查不到就等提交时的权威核对，不打断填写。
    }
  };

  const submit = () => {
    request({
      kind: "benefit-create",
      name,
      gold: rows.filter((r) => r.kind === "gold").reduce((sum, r) => sum + Number(r.count || 0), 0),
      cera: rows.filter((r) => r.kind === "cera").reduce((sum, r) => sum + Number(r.count || 0), 0),
      items: itemRows.map((r) => ({ id: r.itemId.trim(), name: r.name, count: Number(r.count || 0) })),
      grantScope: scope,
      audience,
      enabled,
    });
  };

  return <div className="motion-section">
        <>
          <div className="workspace-intro">
            <div>
              <h2>福利</h2>
              <p>金币、点券和多种道具可以放在同一条规则里，按规则自动发放并保留领取记录</p>
            </div>
            <button className="primary" onClick={() => setCreate(!create)}>
              <Plus size={16} />
              {create ? "收起表单" : "创建规则"}
            </button>
          </div>
          <BenefitReconciliation />
          {create && (
            <div className="benefit-create-layout">
            <form
              className="glass content-panel benefit-create"
              onSubmit={(e) => {
                e.preventDefault();
                submit();
              }}
            >
              <div className="field-grid">
                <Field label="规则名称">
                  <input
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                </Field>
                <Field label="领取次数">
                  <select aria-label="领取次数" value={scope}
                    disabled={hasCera} onChange={(e) => setGrantScope(e.target.value as typeof grantScope)}>
                    <option value="character">每角色一次</option>
                    <option value="account">每账号一次</option>
                  </select>
                </Field>
                <Field label="发放对象" hint="仅新建：规则创建前已存在的账号和角色不再补发">
                  <select aria-label="发放对象" value={audience} onChange={(e) => setAudience(e.target.value as BenefitAudience)}>
                    <option value="all">全部（现有 + 新建）</option>
                    <option value="existing">仅现有账号与角色</option>
                    <option value="new">仅新建账号与角色</option>
                  </select>
                </Field>
              </div>

              <div className="reward-editor">
                <div className="reward-editor-head">
                  <strong>奖励内容</strong>
                  <small>金币、点券、道具可同时发放，每项单独设置数量</small>
                </div>
                {rows.map((row) => (
                  <Fragment key={row.key}>
                  <div className="reward-row">
                    <span className={`reward-kind reward-kind-${row.kind}`}>
                      {row.kind === "gold" ? "金币" : row.kind === "cera" ? "点券" : "道具"}
                    </span>
                    {row.kind === "item" ? (
                      <div className="reward-item">
                        <input
                          inputMode="numeric"
                          pattern="[1-9][0-9]*"
                          placeholder="物品 ID"
                          value={row.itemId}
                          onChange={(e) => patchRow(row.key, { itemId: e.target.value, name: "" })}
                          onBlur={(e) => void resolveName(row.key, e.target.value)}
                        />
                        <button
                          type="button"
                          className={`secondary reward-pick${pickingKey === row.key ? " is-open" : ""}`}
                          onClick={() => setPickingKey(pickingKey === row.key ? "" : row.key)}
                        >
                          <Search size={14} />
                          {pickingKey === row.key ? "收起" : row.itemId ? "换一个" : "搜索"}
                        </button>
                        <small className={row.name ? "cell-meta" : "cell-meta muted"}>
                          {row.name || (row.itemId ? "未核对" : "未选择物品")}
                        </small>
                      </div>
                    ) : (
                      <span className="reward-unit">{row.kind === "gold" ? "每份发放" : "每账号存入"}</span>
                    )}
                    <input
                      className="reward-count"
                      type="number"
                      required
                      min="1"
                      max="2147483647"
                      step="1"
                      value={row.count}
                      onChange={(e) => patchRow(row.key, { count: Number(e.target.value) })}
                    />
                    <button type="button" className="icon-button reward-remove" aria-label="移除这项奖励" onClick={() => removeRow(row.key)}>
                      <Minus size={14} />
                    </button>
                  </div>
                  {/* 就地选道具：把完整目录（分类 / 筛选 / 表格 / 翻页）铺在当前行下面，
                      不再挤到右边缩成窄栏，也不用为了翻页跑到别处 */}
                  {pickingKey === row.key && <ItemPicker inline api={state.api} selectedId={row.itemId}
                    onChoose={(items: CatalogItem[]) => {
                      const picked = items[0];
                      if (!picked) return;
                      patchRow(row.key, { itemId: picked.id, name: picked.name });
                      setPickingKey("");
                    }} />}
                  </Fragment>
                ))}
                <div className="reward-add">
                  <button type="button" className="secondary" disabled={!!goldRow} onClick={() => addRow("gold")}>
                    <Plus size={14} /> 金币
                  </button>
                  <button type="button" className="secondary" disabled={!!ceraRow} onClick={() => addRow("cera")}>
                    <Plus size={14} /> 点券
                  </button>
                  <button type="button" className="secondary" disabled={itemRows.length >= 5} onClick={() => addRow("item")}>
                    <Plus size={14} /> 道具
                  </button>
                </div>
              </div>

              {hasCera && <p className="muted benefit-reward-hint">点券是账号级货币，含点券的规则按账号发放，每个账号只发一次；其余奖励随邮件发给收件角色。</p>}
              {itemRows.length > 0 && <p className="muted benefit-reward-hint">道具通过邮件发放，装备每封数量为 1。一条规则最多 5 种道具。</p>}
              {badItem && <p className="benefit-error-hint">道具行的物品 ID 需要填写有效数字</p>}
              <div className="check-options">
                <label className="checkline">
                  <CheckBox
                    label="创建后立即启用"
                    checked={enabled}
                    onChange={() => setEnabled(!enabled)}
                  />
                  创建后立即启用
                </label>
              </div>
              <div className="form-footer">
                <span>
                  {rows.length} 项奖励 · {audienceLabel[audience]} · {scope === "account" ? "每账号一次" : "每角色一次"}
                </span>
                <button className="primary" disabled={!!badItem || rows.length === 0}>
                  <Gift size={16} />
                  创建{enabled ? "并启用" : ""}
                </button>
              </div>
            </form>
            </div>
          )}
          <div className="table-panel glass">
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>规则</th>
                    <th>发放内容</th>
                    <th>已发放</th>
                    <th>状态</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {state.benefits.map((b) => (
                    <tr key={b.id}>
                      <td>
                        <strong>{b.name}</strong>
                        <small className="cell-meta">
                          {audienceLabel[b.audience || "all"]}{" "}
                          · {b.scopeLabel || "每角色一次"}
                        </small>
                      </td>
                      <td className="gold-text">{b.rewardSummary || `金币 ${number(b.gold)}`}</td>
                      <td>
                        {live ? (
                          <button
                            className="text-button"
                            onClick={() => {
                              setCampaignId(b.id);
                            }}
                          >
                            {b.sent === undefined
                              ? "查看发放情况"
                              : `${b.sent} ${b.grantScope === "account" ? "个账号" : "位角色"} · 查看`}
                          </button>
                        ) : (
                          `${b.recipients.length} ${b.grantScope === "account" ? "个账号" : "位角色"}`
                        )}
                      </td>
                      <td>
                        <Pill tone={b.enabled ? "green" : "neutral"}>
                          {b.enabled ? "已启用" : "已暂停"}
                        </Pill>
                      </td>
                      <td>
                        {live && <button className="secondary" disabled={!b.enabled || !live.meta.features.backgroundBenefits}
                          onClick={() => request({ kind: "benefit-redeliver", id: b.id })}>补发未收到</button>}
                        <button
                          className="secondary"
                          onClick={() =>
                            request({ kind: "benefit-toggle", id: b.id })
                          }
                        >
                          {b.enabled ? <Pause size={14} /> : <Play size={14} />}{" "}
                          {b.enabled ? "暂停" : "启用"}
                        </button>
                        <button className="secondary" disabled={!!live&&!state.api?.features["benefits.delete"]}
                          onClick={() => request({kind:"benefit-delete",id:b.id})}><Trash2 size={14}/>删除</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>

      <LoadMore show={!!state.api?.benefitNext} onClick={() => void live?.guard(() => live.benefits(true))} />
      {live && campaignId && <TaskDetail id={campaignId} campaignId={campaignId} onClose={() => setCampaignId("")} request={request} />}
    </div>;
}
