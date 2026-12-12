import { useEnterMotion } from "../motion";
import { useState, useEffect } from "react";
import {
  Send,
  X,
  Users,
  Package,
  Mail as MailIcon,
  Trash2,
  History,
  Coins,
  ChevronDown,
  ChevronUp,
} from "lucide-react";
import { useLive } from "../api/context";
import { LoadMore, TaskDetail } from "../api/controls";
import { segment } from "../api/http";
import type { Attachment } from "../domain";
import { resolveRecipients } from "../domain";
import { itemExpirationLabel } from "../item-expiration";
import {
  Tabs,
  Field,
  Pill,
  Modal,
  CheckBox,
  Empty,
  toggle,
  number,
  timestamp,
  type PageProps,
} from "../ui";
import { PlayerPicker } from "./Players";
import { ItemPicker } from "../ItemPicker";
import { appendAttachments } from "../item-picker";

/** 网关 GET /api/v1/items/{id}/grant-options 里与发放相关的字段（见 gmGrantOptionsCapability）。 */
type GrantCaps = {
  kind?: string;
  equipment?: {
    canUpgrade?: boolean;
    canAmplify?: boolean;
    canForge?: boolean;
    maxUpgradeLevel?: number;
    maxForgingLevel?: number;
  };
};

/** 增幅类型的中文名，与网关 gmResolveAmplifyGrant 的口径一致。 */
const amplifyLabels = ["无", "体力", "精神", "力量", "智力"];

export function MailPage({
  state,
  character,
  selection,
  setSelection,
  request,
  notify,
}: PageProps) {
  const live = useLive();
  const [taskId, setTaskId] = useState("");
  const [tab, setTab] = useState<"compose" | "inbox" | "history">("compose"),
    [picker, setPicker] = useState(false),
    [title, setTitle] = useState("冒险补给"),
    [body, setBody] = useState("祝各位勇士冒险愉快！"),
    [gold, setGold] = useState(0),
    [items, setItems] = useState<Attachment[]>([]),
    [checked, setChecked] = useState<string[]>([]),
    [viewMail, setViewMail] = useState(""),
    // 收件人范围：手动勾选 / 仅在线 / 全部角色（后两者由服务端名册解析）。
    [scope, setScope] = useState<"manual" | "online" | "all">("manual"),
    [scopeIds, setScopeIds] = useState<string[]>([]),
    [scopeBusy, setScopeBusy] = useState(false),
    // 写邮件卡片是否展开（收起后把屏幕让给物品查找）。
    [composeOpen, setComposeOpen] = useState(true),
    // 每件装备的发放能力位（能不能强化/增幅/锻造、锻造上限多少），按道具号缓存。
    [grants, setGrants] = useState<Record<string, GrantCaps>>({}),
    // 「发全套」正在查询的道具号（按钮转圈用）。
    [setBusy, setSetBusy] = useState("");

  // 装备附件的三个框能不能渲染、上限多少，一律由服务端 grant-options 决定：
  // 装备才支持强化与增幅，且只有武器可锻。拿不到能力位就不渲染那几框
  // （提交时服务端仍会再校验一遍），绝不按"猜"渲染一个注定被拒的输入框。
  useEffect(() => {
    if (!live) return;
    // 对**每件**附件都取一次能力位。别按 kind 过滤：附件是 CatalogItem 展开来的，
    // 而 itemDTO 把种类放在 remote.kind、附件上没有顶层 kind —— 按它过滤会一件都取不到。
    const pending = items.filter((i) => !grants[i.id]);
    if (!pending.length) return;
    let cancelled = false;
    void (async () => {
      const next: Record<string, GrantCaps> = {};
      await Promise.all(pending.map(async (i) => {
        try {
          next[i.id] = (await live.http.get(`/api/v1/items/${segment(i.id)}/grant-options`)).data as GrantCaps;
        } catch {
          // 能力位读不到就保持不渲染；不要让整页报错。
        }
      }));
      if (!cancelled && Object.keys(next).length) setGrants((g) => ({ ...g, ...next }));
    })();
    return () => { cancelled = true; };
  }, [items, live, grants]);

  /** 改单个附件的字段（强化/增幅/锻造都是按附件维护的）。 */
  const patchItem = (id: string, patch: Partial<Attachment>) =>
    setItems((prev) => prev.map((x) => (x.id === id ? { ...x, ...patch } : x)));

  /** 数字输入夹到 [min,max]：空串/非法值回退到 min，不把 NaN 传进命令。 */
  const clampInt = (raw: string, min: number, max: number) => {
    const value = Math.trunc(Number(raw));
    if (!Number.isFinite(value)) return min;
    return Math.min(max, Math.max(min, value));
  };

  /** 把某件装备所属套装的全部成员一次加进附件（每件 1 个，装备每封邮件数量为 1）。 */
  async function addWholeSet(item: Attachment) {
    if (!live) { notify("当前服务不可用，无法读取套装"); return; }
    setSetBusy(item.id);
    try {
      // 必须在 /api/v1/items/ 前缀下：该前缀由 GMService 本地处理，而 PVF 只在
      // GMService 侧配置（PlayerGateway 没有 PVF 源，放它那边会 503 读不到数据）。
      const { data } = await live.http.get(`/api/v1/items/${segment(item.id)}/set-pieces`);
      const pieces: { itemId: string; name: string }[] = data.pieces || [];
      if (!data.hasSet || !pieces.length) { notify(`${item.name} 不属于任何套装`); return; }
      setItems((prev) => {
        const next = new Map(prev.map((x) => [x.id, { ...x }]));
        for (const piece of pieces) {
          const existing = next.get(piece.itemId);
          // 装备每封邮件数量恒为 1：已经在附件里的也压回 1，但保留已填的强化/增幅/锻造。
          next.set(piece.itemId, existing
            ? { ...existing, count: 1 }
            : { id: piece.itemId, name: piece.name, count: 1, enhance: 0, amplify: 0, forge: 0 });
        }
        return [...next.values()];
      });
      const missing: { name: string }[] = data.missing || [];
      notify(missing.length
        ? `已加入 ${pieces.length} 件；当前 PVF 缺 ${missing.length} 件：${missing.map((m) => m.name).join("、")}`
        : `已加入「${data.setName}」全套 ${pieces.length} 件`);
    } catch (e) {
      notify(e instanceof Error ? e.message : "读取套装成员失败");
    } finally {
      setSetBusy("");
    }
  }
  useEffect(() => {
    if (!live || tab === "compose") return;
    void live.guard(() => tab === "inbox" ? live.mailbox() : live.tasks());
    return () => live.cancelScope(tab === "inbox" ? "mailbox" : "tasks");
  }, [live, tab, character.id]);
  const manualRecipients = resolveRecipients(state, selection),
    recipients = scope === "manual" ? manualRecipients : scopeIds,
    mails = state.mails.filter((m) => m.characterId === character.id),
    opened = mails.find((m) => m.id === viewMail);
  useEffect(() => {
    if (live && viewMail) void live.guard(() => live.mail(viewMail));
  }, [live, viewMail]);
  useEffect(() => {
    if (scope === "manual" || !live) { setScopeIds([]); setScopeBusy(false); return; }
    let cancelled = false;
    setScopeIds([]);
    setScopeBusy(true);
    void live.guard(async () => {
      try {
        const ids = await live.collectCharacterIds(scope === "online");
        if (!cancelled) setScopeIds(ids);
      } finally {
        if (!cancelled) setScopeBusy(false);
      }
    });
    return () => { cancelled = true; };
  }, [scope, live]);
  const motion = useEnterMotion(tab);
  return (
    <div ref={motion} className="motion-section">
      <div className="section-tabs">
        <Tabs
          label="邮件工作区"
          items={[
            { id: "compose", label: "发送邮件" },
            { id: "inbox", label: `角色邮箱 (${mails.length})` },
            { id: "history", label: "发放记录" },
          ]}
          value={tab}
          onChange={value => { live?.navigate("mail", true); setTab(value); }}
        />
      </div>
      {tab === "compose" ? (
        <div className="compose-layout item-compose-layout">
          <form
            className="glass content-panel"
            onSubmit={(e) => {
              e.preventDefault();
              request({ kind: "mail", recipients, title, body, gold, items });
            }}
          >
            <div className="panel-heading">
              <h2>写一封邮件</h2>
              <div className="compose-heading-actions">
                <Pill>系统邮件</Pill>
                <button
                  type="button"
                  className="compose-toggle"
                  aria-expanded={composeOpen}
                  aria-controls="mail-compose-body"
                  onClick={() => setComposeOpen((open) => !open)}
                >
                  {composeOpen ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                  {composeOpen ? "收起" : "展开"}
                </button>
              </div>
            </div>
            <div id="mail-compose-body" className="compose-body" hidden={!composeOpen}>
            <div className="recipient-scope" role="group" aria-label="收件人范围">
              {([
                { id: "manual", label: "手动选择", hint: "从账号与角色里勾选具体收件人" },
                { id: "online", label: "仅在线角色", hint: "只发给当前在线的角色" },
                { id: "all", label: "全部角色", hint: "全部角色发放，含离线（上线后可在邮箱领取）" },
              ] as const).map((option) => (
                <button
                  key={option.id}
                  type="button"
                  title={option.hint}
                  aria-pressed={scope === option.id}
                  className={scope === option.id ? "active" : ""}
                  onClick={() => setScope(option.id)}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <div className="recipient-strip">
              <Users size={19} />
              <div>
                <strong>{scopeBusy ? "正在统计收件角色…" : `${recipients.length} 个收件角色`}</strong>
                <span>
                  {scope === "manual"
                    ? state.characters
                        .filter((c) => recipients.includes(c.id))
                        .map((c) => c.name)
                        .join("、") || "尚未选择收件角色"
                    : scope === "online"
                      ? "范围：当前在线的全部角色"
                      : "范围：全部角色（含离线）"}
                </span>
              </div>
              <button
                type="button"
                className="secondary"
                disabled={scope !== "manual"}
                onClick={() => setPicker(true)}
              >
                {scope === "manual" ? "选择收件人" : "范围已固定"}
              </button>
            </div>
            <Field label="邮件标题">
              <input
                required
                maxLength={80}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="输入邮件标题"
              />
            </Field>
            <Field label="邮件正文">
              <textarea
                rows={4}
                value={body}
                onChange={(e) => setBody(e.target.value)}
                placeholder="给冒险家的话"
              />
            </Field>
            <div className="form-divider" />
            <div className="panel-heading">
              <h3>附件与金币</h3>
              <span className="muted">{items.length} 种物品</span>
            </div>
            {!items.length && <p className="attachment-empty">从物品列表添加附件，可一次勾选多种物品。</p>}
            <div className="attachment-list">
              {items.map((i) => (
                <div key={i.id}>
                  <Package size={19} />
                  <span>
                    <strong>{i.name}</strong>
                    <small>ID {i.id} · {itemExpirationLabel(i.expiration)}</small>
                  </span>
                  <label>
                    数量
                    <input
                      aria-label={`${i.name} 数量`}
                      type="number"
                      min={1}
                      max={99999}
                      value={i.count}
                      onChange={(e) =>
                        setItems(
                          items.map((x) =>
                            x.id === i.id
                              ? { ...x, count: Number(e.target.value) }
                              : x,
                          ),
                        )
                      }
                    />
                  </label>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`移除 ${i.name}`}
                    onClick={() => setItems(items.filter((x) => x.id !== i.id))}
                  >
                    <X size={16} />
                  </button>
                  {(() => {
                    const grant = grants[i.id];
                    // 种类只认服务端 grant-options 里的 kind（附件对象本身没有顶层 kind）。
                    if (!grant || grant.kind !== "equipment") return null;
                    const caps = grant.equipment || {};
                    const maxUpgrade = caps.maxUpgradeLevel ?? 31;
                    const maxForge = caps.maxForgingLevel ?? 0;
                    return (
                      <div className="attachment-options">
                        {caps.canUpgrade && (
                          <label>
                            强化
                            <input
                              aria-label={`${i.name} 强化等级`}
                              type="number"
                              min={0}
                              max={maxUpgrade}
                              value={i.enhance || 0}
                              onChange={(e) => patchItem(i.id, { enhance: clampInt(e.target.value, 0, maxUpgrade) })}
                            />
                          </label>
                        )}
                        {caps.canAmplify && (
                          <label>
                            增幅
                            <select
                              aria-label={`${i.name} 增幅类型`}
                              value={i.amplify || 0}
                              onChange={(e) => patchItem(i.id, { amplify: Number(e.target.value) })}
                            >
                              {amplifyLabels.map((label, index) => (
                                <option key={label} value={index}>{index ? `${index} ${label}` : label}</option>
                              ))}
                            </select>
                          </label>
                        )}
                        {caps.canForge && (
                          <label>
                            锻造
                            <input
                              aria-label={`${i.name} 锻造等级`}
                              type="number"
                              min={0}
                              max={maxForge}
                              value={i.forge || 0}
                              onChange={(e) => patchItem(i.id, { forge: clampInt(e.target.value, 0, maxForge) })}
                            />
                          </label>
                        )}
                        <button
                          type="button"
                          className="secondary"
                          disabled={setBusy === i.id}
                          onClick={() => void addWholeSet(i)}
                        >
                          {setBusy === i.id ? "读取套装…" : "发全套"}
                        </button>
                      </div>
                    );
                  })()}
                </div>
              ))}
            </div>
            <Field label="每个角色获得的金币">
              <input
                type="number"
                min="0"
                max="2147483647"
                value={gold}
                onChange={(e) => setGold(Number(e.target.value))}
              />
            </Field>
            </div>
            <div className="form-footer">
              <span>发送后在发放记录中查看结果</span>
              <button
                className="primary"
                disabled={
                  state.api?.busy || !recipients.length ||
                  (!items.length && gold === 0 && !body.trim())
                }
              >
                <Send size={16} />
                发送给 {recipients.length} 个角色
              </button>
            </div>
          </form>
          <aside className="item-picker-column">
            <ItemPicker api={state.api} multiple addedIds={items.map(i => i.id)} addedItems={items} onChoose={(selected, count) => setItems(appendAttachments(items, selected, count))} />
          </aside>
        </div>
      ) : tab === "inbox" ? (
        <div className="table-panel glass">
          <div className="panel-heading">
            <h2>{character.name} 的邮箱</h2>
            <button
              className="danger-button"
              disabled={!checked.length}
              onClick={() => request({ kind: "delete-mail", ids: checked })}
            >
              <Trash2 size={15} />
              删除选中
            </button>
          </div>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th className="check-cell">
                    <CheckBox
                      label="全选邮件"
                      checked={
                        mails.length > 0 &&
                        mails.every((m) => checked.includes(m.id))
                      }
                      onChange={() =>
                        setChecked(
                          mails.every((m) => checked.includes(m.id))
                            ? []
                            : mails.map((m) => m.id),
                        )
                      }
                    />
                  </th>
                  <th>邮件</th>
                  <th>附件 / 金币</th>
                  <th>领取状态</th>
                  <th>收到时间</th>
                </tr>
              </thead>
              <tbody>
                {mails.map((m) => (
                  <tr key={m.id}>
                    <td>
                      <CheckBox
                        label={`选择邮件 ${m.title}`}
                        checked={checked.includes(m.id)}
                        onChange={() => setChecked(toggle(checked, m.id))}
                      />
                    </td>
                    <td>
                      <button
                        className="text-button"
                        onClick={() => setViewMail(m.id)}
                      >
                        <MailIcon size={16} />
                        {m.title}
                      </button>
                      <small className="cell-meta">{m.sender}</small>
                    </td>
                    <td>
                      {live ? "查看附件" : `${m.items.length} 件`} ·{" "}
                      {number(m.gold)} 金币
                    </td>
                    <td>
                      <Pill tone={m.claimed ? "neutral" : "cyan"}>
                        {m.claimed ? "已领取" : "未领取"}
                      </Pill>
                    </td>
                    <td className="muted">{timestamp(m.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!mails.length && <Empty title="邮箱暂无邮件" />}
        </div>
      ) : (
        <div className="glass content-panel">
          <h2>
            <History size={19} />
            发放记录
          </h2>
          <div className="activity-list">
            {state.receipts
              .filter((r) => r.kind === "mail" || r.kind.startsWith("benefit"))
              .map((r) => (
                <div key={r.id}>
                  <span className="activity-icon">
                    <Send size={16} />
                  </span>
                  <div>
                    {live ? (
                      <button
                        className="text-button"
                        onClick={() => setTaskId(r.id)}
                      >
                        {r.summary}
                      </button>
                    ) : (
                      <strong>{r.summary}</strong>
                    )}
                    <small>{r.target}</small>
                  </div>
                  <time>{timestamp(r.at)}</time>
                </div>
              ))}
          </div>
          {!state.receipts.some(
            (r) => r.kind === "mail" || r.kind.startsWith("benefit"),
          ) && (
            <Empty
              title="尚无发放记录"
              detail="完成一次发送后，结果会显示在这里"
            />
          )}
        </div>
      )}
      <LoadMore
        show={
          tab === "inbox"
            ? !!state.api?.mailNext
            : tab === "history"
              ? !!state.api?.taskNext
              : false
        }
        onClick={() =>
          void live?.guard(() =>
            tab === "inbox"
              ? live.mailbox(true)
              : tab === "history"
                ? live.tasks(true)
                : Promise.resolve(),
          )
        }
      />
      {picker && (
        <Modal
          title="选择收件账号与角色"
          wide
          onClose={() => setPicker(false)}
          footer={
            <button className="primary" onClick={() => setPicker(false)}>
              使用 {recipients.length} 个角色
            </button>
          }
        >
          <PlayerPicker
            state={state}
            selection={selection}
            setSelection={setSelection}
          />
        </Modal>
      )}
      {live && taskId && (
        <TaskDetail
          id={taskId}
          onClose={() => setTaskId("")}
          request={request}
        />
      )}
      {opened && (
        <Modal title={opened.title} onClose={() => setViewMail("")}>
          <p className="muted">
            {opened.sender} · {timestamp(opened.createdAt)}
          </p>
          <p className="mail-body">{opened.body}</p>
          <div className="attachment-list">
            {opened.items.map((i, n) => (
              <div key={n}>
                <Package size={18} />
                <span>{i.name}</span>
                <b>× {number(i.count)}</b>
              </div>
            ))}
            <div>
              <Coins size={18} />
              <span>金币</span>
              <b>{number(opened.gold)}</b>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
