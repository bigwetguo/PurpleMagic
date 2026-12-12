import { activityChanges, demoActivities, type ActivitySnapshot, type ActivityChange } from "./activities.ts";
export type Section =
  "query" | "inventory" | "mail" | "quests" | "gm" | "benefits" | "activities" | "anti-cheat" | "accounts" | "settings"
  | "hot-update" | "system"
  | "auction-bot" | "magic-seal";
export type InventoryTab =
  | "bag"
  | "equipped"
  | "petbag"
  | "warehouse"
  | "account"
  | "pets"
  | "avatars"
  | "emblems";
export type Character = {
  id: string;
  accountId: string;
  name: string;
  job: string;
  level: number;
  online: boolean | null;
  jobCode?: string;
  growType?: number;
  gold: number;
  sp: number;
  tp: number;
};
export type Account = {
  id: string;
  name: string;
  adventureName?: string;
  points: number;
  tokens: number;
  status: "正常" | "限制登录";
  characterCount?: number;
  rawPoints?: string;
};
export type ItemExpiration = { known: boolean; absoluteExpireTime: number; usablePeriodDays: number };
export type Item = {
  expiration?: ItemExpiration;
  key: string;
  characterId: string;
  accountId?: string;
  tab: InventoryTab;
  slot: number;
  id: string;
  name: string;
  category: string;
  rarity: "普通" | "高级" | "稀有" | "神器" | "史诗" | "传说";
  count: number;
  level: number;
  enhance: number;
  amplify: number;
  forge: number;
  bound: boolean;
  version: number;
  remote?: {
    container: string;
    revision?: string;
    pvf?: string;
    options?: Record<string, any>;
    attributes?: Record<string, any>;
    relatedRevision?: string;
    expiresAt?: string | null;
    known: boolean;
    kind?: string;
    subtype?: string;
  };
};
export type Quest = {
  id: string;
  name: string;
  chapter: string;
  kind: string;
  level: number;
};
export type Attachment = {
  expiration?: ItemExpiration;
  id: string;
  name: string;
  count: number;
  enhance: number;
  /** 增幅（红字）类型：0 无 / 1 体力 / 2 精神 / 3 力量 / 4 智力。 */
  amplify?: number;
  /** 武器锻造等级（0 = 不锻）。仅武器可锻，上限由 grant-options 的 maxForgingLevel 决定。 */
  forge?: number;
};
export type Mail = {
  id: string;
  characterId: string;
  title: string;
  body: string;
  sender: string;
  gold: number;
  items: Attachment[];
  createdAt: string;
  claimed: boolean;
};
export type Receipt = {
  id: string;
  kind: string;
  target: string;
  summary: string;
  at: string;
  details?: Record<string, any>;
};
/** 一条福利规则里的道具行；id 为物品编号，count 为每个收件对象发放数量。 */
export type BenefitItem = { id: string; name?: string; count: number };
/** 发放对象：全部（现有+新建）、仅现有、仅新建。 */
export type BenefitAudience = "all" | "existing" | "new";
export type Benefit = {
  cera?: number;
  items?: BenefitItem[];
  grantScope?: "character" | "account";
  audience?: BenefitAudience;
  id: string;
  name: string;
  gold: number;
  enabled: boolean;
  recipients: string[];
  eligibleIds?: string[];
  revision?: number;
  sent?: number;
  scopeLabel?: string;
  rewardSummary?: string;
};
export type News = {
  id: string;
  title: string;
  body: string;
  published: boolean;
  category?: string;
  date?: string;
  format?: "text" | "markdown";
  originId?: string;
  sourceRevision?: string;
};
export type State = {
  activities?: ActivitySnapshot;
  api?: import("./api/model").LiveData;
  schema: 1;
  accounts: Account[];
  characters: Character[];
  items: Item[];
  mails: Mail[];
  questStates: Record<string, Record<string, string>>;
  benefits: Benefit[];
  receipts: Receipt[];
  news: News[];
  sources: { download: string; gameHost: string; gamePort: number };
};
export type Selection = { accounts: string[]; characters: string[] };
export type Command =
  | { kind: "activity-save"; revision: number; activities: ActivityChange[] }
  | {
      kind: "item";
      key: string;
      version: number;
      patch: Pick<Item, "count" | "enhance" | "amplify" | "forge" | "bound">;
      expirationDays?: number;
    }
  | { kind: "delete-items"; keys: string[] }
  | { kind: "replace-item"; key: string; version: number; itemId: string }
  | { kind: "reset-skill-points"; characterId: string }
  | { kind: "rename-character"; characterId: string; expectedName: string; newName: string }
  | { kind: "premium-grant"; accountId: string; days: number }
  | { kind: "rename-adventure"; accountId: string; expectedName: string; newName: string }
  | {
      kind: "mail";
      recipients: string[];
      title: string;
      body: string;
      gold: number;
      items: Attachment[];
    }
  | { kind: "delete-mail"; ids: string[] }
  | {
      kind: "quest";
      selectedTargets?: boolean;
      characterId: string;
      ids: string[];
      status: "completed" | "active";
    }
  | {
      kind: "growth";
      characterId: string;
      level: number;
      job: string;
      sp: number;
      tp: number;
    }
  | {
      kind: "currency";
      characterId: string;
      gold: number;
      points: number;
      pointsText?: string;
      tokens: number;
    }
  | {
      kind: "benefit-create";
      name: string;
      gold: number;
      cera: number;
      items: BenefitItem[];
      grantScope?: "character" | "account";
      audience?: BenefitAudience;
      enabled: boolean;
    }
  | { kind: "benefit-toggle"; id: string }
  | { kind: "benefit-delete"; id: string }
  | { kind: "benefit-redeliver"; id: string }
  | { kind: "task-control"; id: string; action: "resume" | "retry" | "pause" }
  | { kind: "news-delete"; id: string; sourceRevision?: string }
  | { kind: "news-move"; id: string; direction: "up" | "down"; sourceRevision?: string }
  | {
      kind: "news";
      id: string;
      title: string;
      body: string;
      published: boolean;
      category?: string;
      date?: string;
      format?: "text" | "markdown";
      sourceRevision?: string;
    }
  | {
      kind: "sources";
      download: string;
      gameHost: string;
      gamePort: number;
      source?: {
        id: string;
        name: string;
        endpoint: string;
        publicKey: string;
        certificateSha256: string;
        enabled: boolean;
      };
    };

export function resolveRecipients(
  state: State,
  selection: Selection,
): string[] {
  const accounts = new Set(selection.accounts),
    ids = new Set(selection.characters);
  return state.characters
    .filter((c) => accounts.has(c.accountId) || ids.has(c.id))
    .map((c) => c.id);
}
function integer(n: number, min = 0, max = 2147483647) {
  if (!Number.isSafeInteger(n) || n < min || n > max)
    throw new Error(
      `请输入 ${min.toLocaleString()}–${max.toLocaleString()} 之间的整数`,
    );
}
function offline(s: State, id: string) {
  const c = s.characters.find((c) => c.id === id);
  if (!c) throw new Error("角色不存在");
  if (c.online) throw new Error(`${c.name} 当前在线，请该角色退出后重试`);
  return c;
}
function requireCharacter(s: State, id: string) {
  const c = s.characters.find((c) => c.id === id);
  if (!c) throw new Error("角色不存在");
  return c;
}

export function benefitReward(command: Extract<Command, { kind: "benefit-create" }>) {
  if (!command.name.trim()) throw new Error("请填写规则名称");
  const items = (command.items || []).map((item) => {
    const id = String(item.id || "").trim();
    if (!/^[1-9]\d*$/.test(id)) throw new Error("请输入有效的物品 ID");
    integer(Number(id), 1);
    integer(item.count, 1);
    return { ...item, id };
  });
  const gold = command.gold > 0 ? command.gold : 0;
  const cera = command.cera > 0 ? command.cera : 0;
  if (gold) integer(gold, 1);
  if (cera) integer(cera, 1);
  if (!gold && !cera && items.length === 0) throw new Error("请至少添加一项奖励");
  if (items.length > 5) throw new Error("一条规则最多 5 种道具");
  // 点券是账号级货币，含点券的规则只能按账号发放。
  const grantScope = cera > 0 ? "account" : command.grantScope || "character";
  const summary = [
    gold ? `金币 ${gold.toLocaleString()}` : "",
    cera ? `点券 ${cera.toLocaleString()}` : "",
    ...items.map((i) => `${i.name || i.id}（${i.id}）× ${i.count.toLocaleString()}`),
  ].filter(Boolean).join("；");
  return { gold, cera, items, grantScope, summary, audience: command.audience || "all" };
}

export function applyCommand(
  input: State,
  command: Command,
  now = new Date().toISOString(),
  requestId: string = crypto.randomUUID(),
): State {
  if (input.receipts.some((r) => r.id === requestId)) return input;
  const s = structuredClone(input);
  let summary = "",
    target = "";
  const deliver = (
    recipients: string[],
    title: string,
    body: string,
    gold: number,
    items: Attachment[],
    batchId = requestId,
  ) => {
    integer(gold);
    if (!title.trim()) throw new Error("请填写邮件标题");
    if (recipients.length === 0) throw new Error("请先选择收件角色");
    for (const i of items) {
      integer(i.count, 1, 99999);
      integer(i.enhance, 0, 31);
      if (!i.id) throw new Error("请选择附件物品");
    }
    for (const id of [...new Set(recipients)]) {
      requireCharacter(s, id);
      s.mails.unshift({
        id: `${batchId}-${id}`,
        characterId: id,
        title,
        body,
        sender: "PurpleMagic",
        gold,
        items: structuredClone(items),
        createdAt: now,
        claimed: false,
      });
    }
  };
  switch (command.kind) {
    case "activity-save": {
      const snapshot = s.activities || structuredClone(demoActivities);
      if (command.revision !== snapshot.revision) throw new Error("活动配置已更新，请刷新后重新确认");
      const changes = activityChanges(snapshot, command.activities);
      for (const change of changes) {
        const row = snapshot.activities.find((v) => v.id === change.id)!;
        row.enabled = change.enabled;
        row.pendingRestart = row.pendingRestart || row.enabled !== row.effectiveEnabled;
      }
      snapshot.revision++;
      snapshot.restartRequired = snapshot.activities.some((v) => v.pendingRestart);
      s.activities = snapshot;
      target = "全服游戏活动";
      summary = changes.map((v) => `${v.name}（#${v.id}）${v.enabled ? "开启" : "关闭"}`).join("；") + " · 配置已保存，游戏服务下次重启生效";
      break;
    }
    case "item": {
      const item = s.items.find((i) => i.key === command.key);
      if (!item) throw new Error("物品不存在");
      if (item.version !== command.version)
        throw new Error("物品已变更，请重新打开详情");
      if (item.tab === "account") {
        if (
          s.characters.some((c) => c.accountId === item.accountId && c.online)
        )
          throw new Error("账号仓库编辑需该账号角色全部离线");
      } else offline(s, item.characterId);
      integer(command.patch.count, 1, 99999);
      integer(command.patch.enhance, 0, 31);
      integer(command.patch.amplify, 0, 31);
      integer(command.patch.forge, 0, 8);
      Object.assign(item, command.patch, { version: item.version + 1 });
      target = item.name;
      summary = "已保存物品属性";
      break;
    }
    case "delete-items": {
      const items = s.items.filter((i) => command.keys.includes(i.key));
      if (!items.length) throw new Error("请选择物品");
      for (const i of items) {
        if (i.tab === "account") {
          if (s.characters.some((c) => c.accountId === i.accountId && c.online))
            throw new Error("账号仓库编辑需该账号角色全部离线");
        } else offline(s, i.characterId);
      }
      s.items = s.items.filter((i) => !command.keys.includes(i.key));
      target = `${items.length} 件物品`;
      summary = "已删除选中物品";
      break;
    }
    case "mail": {
      deliver(
        command.recipients,
        command.title,
        command.body,
        command.gold,
        command.items,
      );
      target = `${new Set(command.recipients).size} 个角色`;
      summary = `已发送「${command.title}」`;
      break;
    }
    case "delete-mail": {
      if (!command.ids.length) throw new Error("请选择邮件");
      s.mails = s.mails.filter((m) => !command.ids.includes(m.id));
      target = `${command.ids.length} 封邮件`;
      summary = "已删除选中邮件";
      break;
    }
    case "quest": {
      const c = offline(s, command.characterId);
      if (!command.ids.length) throw new Error("请选择任务");
      s.questStates[c.id] ??= {};
      for (const id of command.ids) s.questStates[c.id][id] = command.status;
      target = c.name;
      summary = `${command.status === "completed" ? "完成" : "重置"} ${command.ids.length} 个任务`;
      break;
    }
    case "premium-grant": {
      const account = s.accounts.find(a => a.id === command.accountId);
      if (!account) throw new Error("账号不存在");
      if (!Number.isInteger(command.days) || command.days < 1 || command.days > 3650) throw new Error("请输入 1–3650 天");
      target = account.name; summary = `黑钻贵族续期 ${command.days} 天`;
      break;
    }
    case "rename-character": {
      const c = offline(s, command.characterId);
      const name = command.newName.trim();
      if (c.name !== command.expectedName) throw new Error("角色名已变化，请刷新后重试");
      if (!name || name.length > 12) throw new Error("请输入有效的角色名");
      if (s.characters.some(v => v.id !== c.id && v.name === name)) throw new Error("角色名已被使用");
      target = c.name;
      summary = `${c.name} → ${name}`;
      c.name = name;
      break;
    }
    case "rename-adventure": {
      const a = s.accounts.find(a => a.id === command.accountId);
      if (!a) throw new Error("账号不存在");
      if (s.characters.some(c => c.accountId === a.id && c.online !== false)) throw new Error("请先退出该账号的游戏连接");
      const current = a.adventureName || "";
      const name = command.newName.trim();
      if (!current) throw new Error("请先在游戏内创建冒险团");
      if (current !== command.expectedName) throw new Error("冒险团名已变化，请刷新后重试");
      if (!name || name.length > 16 || /[\s\p{Cc}]/u.test(name)) throw new Error("请输入有效的冒险团名");
      if (s.accounts.some(v => v.id !== a.id && v.adventureName?.toLowerCase() === name.toLowerCase())) throw new Error("冒险团名已被使用");
      target = a.name;
      summary = `冒险团：${current} → ${name}`;
      a.adventureName = name;
      break;
    }
    case "growth": {
      const c = offline(s, command.characterId);
      integer(command.level, 1, 90);
      integer(command.sp, 0, 99999);
      integer(command.tp, 0, 999);
      if (!command.job.trim()) throw new Error("请选择职业");
      Object.assign(c, {
        level: command.level,
        job: command.job,
        sp: command.sp,
        tp: command.tp,
      });
      target = c.name;
      summary = "已保存角色成长";
      break;
    }
    case "currency": {
      const c = offline(s, command.characterId);
      const a = s.accounts.find((a) => a.id === c.accountId)!;
      integer(command.gold);
      integer(command.points);
      integer(command.tokens);
      c.gold = command.gold;
      a.points = command.points;
      a.tokens = command.tokens;
      target = c.name;
      summary = "已保存金币与账号点券";
      break;
    }
    case "benefit-create": {
      const reward = benefitReward(command);
      const b: Benefit = {
        id: requestId,
        name: command.name,
        gold: reward.gold,
        cera: reward.cera,
        items: reward.items,
        grantScope: reward.grantScope,
        audience: reward.audience,
        scopeLabel: reward.grantScope === "account" ? "每账号一次" : "每角色一次",
        rewardSummary: reward.summary,
        enabled: command.enabled,
        recipients: [],
        eligibleIds: s.characters.map((c) => c.id),
      };
      s.benefits.unshift(b);
      target = b.name;
      summary = b.enabled ? "规则已启用，已自动发放" : "规则已保存";
      break;
    }
    case "benefit-redeliver": {
      throw new Error("请连接服务后补发福利");
    }
    case "benefit-delete": {
      const b = s.benefits.find(b => b.id === command.id);
      if (!b) throw new Error("规则不存在");
      target = b.name; summary = "福利规则已删除";
      s.benefits = s.benefits.filter(b => b.id !== command.id);
      break;
    }
    case "benefit-toggle": {
      const b = s.benefits.find((b) => b.id === command.id);
      if (!b) throw new Error("规则不存在");
      b.enabled = !b.enabled;
      target = b.name;
      summary = b.enabled ? "规则已启用，已自动检查收件名单" : "规则已暂停";
      break;
    }
    case "news-delete": {
      const n = s.news.find(n => n.id === command.id);
      if (!n) throw new Error("公告已删除");
      s.news = s.news.filter(n => n.id !== command.id);
      target = n.title; summary = "公告已删除"; break;
    }
    case "news-move": {
      const i = s.news.findIndex(n => n.id === command.id), j = i + (command.direction === "up" ? -1 : 1);
      if (i >= 0 && j >= 0 && j < s.news.length) [s.news[i], s.news[j]] = [s.news[j], s.news[i]];
      target = "公告列表"; summary = "公告顺序已更新"; break;
    }
    case "news": {
      if (!command.title.trim() || !command.body.trim())
        throw new Error("请填写公告标题和正文");
      const n = s.news.find((n) => n.id === command.id);
      if (n)
        Object.assign(n, {
          title: command.title,
          body: command.body,
          category: command.category, date: command.date, format: command.format,
          published: command.published,
        });
      else
        s.news.unshift({
          id: requestId,
          title: command.title,
          body: command.body,
          category: command.category, date: command.date, format: command.format,
          published: command.published,
        });
      target = command.title;
      summary = command.published ? "公告已发布" : "公告草稿已保存";
      break;
    }
    case "sources": {
      let u: URL;
      try {
        u = new URL(command.download);
      } catch {
        throw new Error("请填写有效的下载源 URL");
      }
      if (!["https:", "http:"].includes(u.protocol))
        throw new Error("下载源必须使用 HTTP 或 HTTPS");
      if (!command.gameHost.trim() || /[\s/]/.test(command.gameHost))
        throw new Error("请填写有效的游戏地址");
      integer(command.gamePort, 1, 65535);
      s.sources = {
        download: u.href,
        gameHost: command.gameHost,
        gamePort: command.gamePort,
      };
      target = "公告与下载源";
      summary = "连接配置已保存";
      break;
    }
  }
  // The local fixture simulates the server scheduler when a rule is created/enabled.
  if (command.kind === "benefit-create" || command.kind === "benefit-toggle")
    for (const b of s.benefits.filter((b) => b.enabled)) {
      let pending = s.characters.filter(
        (c) =>
          !b.recipients.includes(c.id) &&
          (b.audience !== "existing" || b.eligibleIds?.includes(c.id)),
      );
      if (b.grantScope === "account") {
        const accounts = new Set(b.recipients.map((id) => s.characters.find((c) => c.id === id)?.accountId));
        pending = pending.filter((c) => {
          if (accounts.has(c.accountId)) return false;
          accounts.add(c.accountId);
          return true;
        });
      }
      if (pending.length) {
        if (b.cera) for (const c of pending) {
          const account = s.accounts.find((a) => a.id === c.accountId)!;
          account.points += b.cera;
        }
        deliver(
          pending.map((c) => c.id),
          b.name,
          b.cera ? `点券 ${b.cera} 已存入账号。` : "福利奖励已送达。",
          b.gold,
          (b.items || []).map((i) => ({ id: i.id, name: i.name || i.id, count: i.count, enhance: 0 })),
          `${requestId}-${b.id}`,
        );
        b.recipients.push(...pending.map((c) => c.id));
      }
    }
  s.receipts.unshift({
    id: requestId,
    kind: command.kind,
    target,
    summary,
    at: now,
  });
  return s;
}
