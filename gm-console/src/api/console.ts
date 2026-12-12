import type {
  Account,
  Character,
  Command,
  InventoryTab,
  Item,
  Section,
  Selection,
  State,
} from "../domain";
import { HttpClient, ApiError, query, segment, safeNumber } from "./http";
import { emptyState, type DTO, type Pending } from "./model";
import { refreshOperation } from "./refresh";
import { prepareOperation, executeOperation } from "./operations";
import {
  catalogFilterKey,
  catalogFilterParams,
  emptyCatalogFilters,
  type CatalogFilters,
} from "../item-picker";

export const containers: Record<InventoryTab, string[]> = {
  bag: [
    "equipment",
    "consumables",
    "materials",
    "quest-items",
    "profession",
    "quickbar",
  ],
  equipped: ["equipped"],
  petbag: ["pet-equipment", "pet-consumables"],
  warehouse: ["warehouse"],
  account: ["account-cargo", "shared"],
  pets: ["pets"],
  avatars: ["avatars"],
  emblems: ["materials"],
};
const jobNames = [
  "鬼剑士",
  "格斗家",
  "神枪手",
  "魔法师",
  "圣职者",
  "女枪手",
  "暗夜使者",
  "男格斗家",
  "男魔法师",
  "黑暗武士",
  "缔造者",
  "女鬼剑士",
  "守护者",
  "魔枪士",
  "女圣职者",
];
export function characterDTO(v: DTO, previous?: Character): Character {
  return {
    ...previous,
    id: String(v.characterId),
    accountId: v.accountId,
    name: v.name,
    job: jobNames[Number(v.job)] || v.job,
    jobCode: v.job,
    growType: v.growType,
    level: v.level,
    online: previous?.online ?? null,
    gold: previous?.gold ?? NaN,
    sp: previous?.sp ?? NaN,
    tp: previous?.tp ?? NaN,
  };
}
export function accountDTO(v: DTO, previous?: Account): Account {
  return {
    ...previous,
    id: v.accountId,
    name: v.name,
    status: v.disabled ? "限制登录" : "正常",
    points: previous?.points ?? NaN,
    tokens: previous?.tokens ?? NaN,
    characterCount: v.characterCount,
  };
}
export function itemDTO(v: DTO, c: Character, tab: InventoryTab): Item {
  const a = v.attributes || {},
    rarities = ["普通", "高级", "稀有", "神器", "史诗", "传说"] as const;
  return {
    key: `${c.id}/${v.container}/${v.slot}`,
    characterId: c.id,
    ...(v.container === "account-cargo" || v.container === "shared"
      ? { accountId: c.accountId }
      : {}),
    tab,
    slot: v.slot,
    id: v.itemId,
    expiration: v.templateExpiration,
    name: v.name || `物品 ${v.itemId}`,
    category:
      v.category ||
      (/avatar emblem/.test(v.tag || "")
        ? "徽章"
        : /avatar/.test(v.tag || "")
          ? "时装"
          : v.tag === "weapon"
            ? "武器"
            : /^(coat|pants|shoulder|waist|shoes)$/.test(v.tag || "")
              ? "防具"
              : /^(ring|amulet|wrist)$/.test(v.tag || "")
                ? "首饰"
                : /^(support|magic stone)$/.test(v.tag || "")
                  ? "辅助装备"
                  : v.tag === "creature"
                    ? "宠物"
                    : /^artifact/.test(v.tag || "")
                      ? "宠物装备"
                      : v.kind === "equipment"
                        ? "装备"
                        : v.container === "consumables"
                          ? "消耗品"
                          : "材料"),
    rarity: rarities[v.rarity] || "普通",
    count: safeNumber(v.count),
    level: v.minimumLevel ?? 0,
    enhance:
      /avatar/i.test(v.tag || "") || v.container === "avatars"
        ? NaN
        : safeNumber(a.reinforce),
    amplify:
      /avatar/i.test(v.tag || "") || v.container === "avatars"
        ? NaN
        : safeNumber(a.amplifyType),
    forge:
      /avatar/i.test(v.tag || "") || v.container === "avatars"
        ? NaN
        : safeNumber(a.forging),
    bound: v.bound,
    version: 0,
    remote: {
      container: v.container,
      revision: v.revisionScope === "summary" ? undefined : v.revision,
      pvf: v.pvfChecksum,
      attributes: a,
      known: v.definitionKnown,
      kind: v.kind,
      subtype: v.tag,
      expiresAt: v.expiresAt,
    },
  };
}
export function merge<T>(old: T[], next: T[], key: (x: T) => string): T[] {
  const m = new Map(old.map((x) => [key(x), x]));
  next.forEach((x) => m.set(key(x), x));
  return [...m.values()];
}

export class ConsoleAPI {
  state = emptyState();
  current = "";
  sectionId: Section = "query";
  http: HttpClient;
  private epoch = 0;
  private retries = new Set<() => Promise<void>>();
  private controllers = new Map<string, AbortController>();
  private selected: Selection = { accounts: [], characters: [] };
  constructor(
    private emit: (s: State) => void,
    http = new HttpClient(),
  ) {
    this.http = http;
  }
  get meta() {
    return this.state.api!;
  }
  publish() {
    this.emit({ ...this.state, api: { ...this.meta } });
  }
  patch(v: Partial<State>) {
    this.state = { ...this.state, ...v };
    this.publish();
  }
  error(e: unknown) {
    if ((e as Error).name === "AbortError") return;
    if (e instanceof ApiError && e.status === 401)
      this.meta.authenticated = false;
    this.meta.error = (e as Error).message;
    this.publish();
  }
  navigate(section: Section, force = false) {
    if (this.sectionId === section && !force) return;
    this.epoch++;
    this.sectionId = section;
    this.http.cancelReads();
    this.controllers.forEach((c) => c.abort());
    this.retries.clear();
    this.meta.reading = 0;
    this.meta.inventory.loading = false;
    this.meta.catalogLoading = false;
    this.meta.error = "";
    this.publish();
  }
  cancelScope(scope: string) {
    this.controllers.get(scope)?.abort();
  }
  async retry() {
    const jobs = [...this.retries];
    this.retries.clear();
    this.meta.error = "";
    this.http.clearCache();
    await Promise.all(jobs.map((job) => this.guard(job)));
  }
  async guard(f: () => Promise<void>, retry = f) {
    const epoch = this.epoch;
    this.meta.reading++;
    this.publish();
    try {
      await f();
    } catch (e) {
      if (epoch === this.epoch && (e as Error).name !== "AbortError") {
        this.retries.add(retry);
        this.error(e);
      }
    } finally {
      if (epoch === this.epoch) {
        this.meta.reading = Math.max(0, this.meta.reading - 1);
        this.publish();
      }
    }
  }
  private async partial(
    jobs: (() => Promise<void>)[],
    retry?: () => Promise<void>,
  ) {
    await Promise.all(jobs.map((job) => this.guard(job, retry)));
  }
  signal(scope: string) {
    this.controllers.get(scope)?.abort();
    const controller = new AbortController();
    this.controllers.set(scope, controller);
    return controller.signal;
  }
  async boot() {
    try {
      const cap = await this.http.capabilities();
      this.meta.features = {
        ...cap.features,
        backgroundMail: !!cap.backgroundMail,
      backgroundBenefits: !!cap.backgroundBenefits,
      };
      this.meta.authenticated = true;
      this.meta.error = "";
      this.restore();
      this.publish();
      if (cap.features["system.settings"]) await this.guard(() => this.systemSettings());
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        this.meta.authenticated = false;
        this.publish();
      } else this.error(e);
    } finally {
      this.meta.authReady = true;
      this.publish();
    }
  }
  async login(key: string, remember = true) {
    const cap = await this.http.login(key, remember);
    this.meta.features = {
      ...cap.features,
      backgroundMail: !!cap.backgroundMail,
      backgroundBenefits: !!cap.backgroundBenefits,
    };
    this.meta.authenticated = true;
    this.meta.authReady = true;
    this.meta.error = "";
    this.restore();
    this.publish();
    if (cap.features["system.settings"]) await this.guard(() => this.systemSettings());
  }
  async logout() {
    await this.http.raw("/api/auth/logout", "POST", {});
    this.navigate("query", true);
    this.http.clearCache();
    this.state = emptyState();
    this.meta.authReady = true;
    this.http.csrf = "";
    this.current = "";
    this.publish();
  }
  restore() {
    try {
      const raw = sessionStorage.getItem("purplemagic-operations-v2");
      if (raw) {
        const saved = JSON.parse(raw);
        if (saved.pending?.id && Array.isArray(saved.pending.steps)) this.meta.pending = saved.pending;
        this.meta.operationHistory = Array.isArray(saved.history)
          ? saved.history.filter((p: Pending) => p?.id && Array.isArray(p.steps) && p.id !== this.meta.pending?.id)
          : [];
      } else {
        const legacy = sessionStorage.getItem("purplemagic-pending-v1");
        if (legacy) {
          const p = JSON.parse(legacy);
          if (p.id && Array.isArray(p.steps)) this.meta.pending = p;
        }
      }
    } catch {}
    this.publish();
  }
  persistPending() {
    sessionStorage.setItem("purplemagic-operations-v2", JSON.stringify({
      pending: this.meta.pending, history: this.meta.operationHistory,
    }));
    sessionStorage.removeItem("purplemagic-pending-v1");
    this.publish();
  }
  operationReceipts() {
    const p = this.meta.pending;
    return p?.confirmed ? [p, ...this.meta.operationHistory] : this.meta.operationHistory;
  }
  canDeleteReceipt(p: Pending) {
    return !(this.meta.busy && this.meta.pending?.id === p.id);
  }
  deleteReceipt(id: string) {
    const p = this.operationReceipts().find(p => p.id === id);
    if (!p || !this.canDeleteReceipt(p)) return;
    if (this.meta.pending?.id === id) this.meta.pending = undefined;
    this.meta.operationHistory = this.meta.operationHistory.filter(p => p.id !== id);
    if (p.error && this.meta.error === p.error) this.meta.error = "";
    this.persistPending();
  }
  clearReceipts(failedOnly = false) {
    const removable = this.operationReceipts().filter(p => this.canDeleteReceipt(p) && (failedOnly ? p.rejected : p.completed || p.rejected));
    const ids = new Set(removable.map(p => p.id));
    if (this.meta.pending && ids.has(this.meta.pending.id)) this.meta.pending = undefined;
    this.meta.operationHistory = this.meta.operationHistory.filter(p => !ids.has(p.id));
    if (removable.some(p => p.error && p.error === this.meta.error)) this.meta.error = "";
    this.persistPending();
  }
  /**
   * 拉取全部角色 ID，供邮件的「仅在线角色 / 全部角色」范围使用。
   *
   * 分页读 /api/v1/characters（每页 100），直到没有 nextCursor。
   * 这里不改 state：收件人范围是邮件页的局部状态，污染全局角色列表会让
   * 「手动选择」里的勾选莫名其妙变多。上限 200 页只是防御性熔断。
   */
  async collectCharacterIds(onlyOnline: boolean): Promise<string[]> {
    const seen = new Set<string>();
    let cursor = "";
    for (let page = 0; page < 200; page++) {
      const { data, page: meta } = await this.http.get<DTO[]>(
        query("/api/v1/characters", {
          q: "",
          limit: 100,
          cursor: cursor || undefined,
          ...(onlyOnline ? { online: "online" } : {}),
        }),
      );
      for (const row of data || []) {
        const id = String((row as DTO).characterId ?? "").trim();
        if (id) seen.add(id);
      }
      cursor = meta?.nextCursor || "";
      if (!cursor) break;
    }
    return [...seen];
  }
  private archivePending() {
    const p = this.meta.pending;
    if (p && (p.confirmed || p.steps.some(step => step.done))) {
      p.hidden = true;
      this.meta.operationHistory = [p, ...this.meta.operationHistory.filter(old => old.id !== p.id)];
    }
    this.meta.pending = undefined;
  }
  async directory(
    mode: "accounts" | "characters",
    q: string,
    more = false,
    accountId = "",
    online = "all",
  ) {
    const signal = this.signal("directory");
    const old = this.meta.directory;
    const cursor =
      more &&
      old.mode === mode &&
      old.q === q &&
      (old.online || "all") === online
        ? old.next
        : "";
    this.meta.error = "";
    this.publish();
    {
      const r = await this.http.get<DTO[]>(
        accountId
          ? `/api/v1/accounts/${segment(accountId)}/characters`
          : query(`/api/v1/${mode}`, {
              q,
              limit: 20,
              cursor,
              ...(mode === "characters" && online !== "all" ? { online } : {}),
            }),
        signal,
      );
      let chars: Character[] = [],
        acc: Account[] = [];
      if (mode === "characters") {
        chars = (r.data || [])
          .filter(
            (v) =>
              !accountId ||
              `${v.name} ${v.characterId}`
                .toLowerCase()
                .includes(q.toLowerCase()),
          )
          .map((v) =>
            characterDTO(
              v,
              this.state.characters.find((c) => c.id === String(v.characterId)),
            ),
          );
        acc = [...new Set(chars.map((c) => c.accountId))].map(
          (id) =>
            this.state.accounts.find((a) => a.id === id) ||
            accountDTO({ accountId: id, name: id }),
        );
      } else {
        acc = (r.data || []).map((v) =>
          accountDTO(
            v,
            this.state.accounts.find((a) => a.id === v.accountId),
          ),
        );
      }
      if (signal.aborted) return;
      const keepChars = this.state.characters.filter(
        (c) =>
          c.id === this.current ||
          this.selected.characters.includes(c.id) ||
          this.selected.accounts.includes(c.accountId) ||
          (more && old.ids.includes(c.id)),
      );
      const allChars = merge(keepChars, chars, (c) => c.id);
      const keepAcc = this.state.accounts.filter(
        (a) =>
          a.id ===
            this.state.characters.find((c) => c.id === this.current)
              ?.accountId ||
          this.selected.accounts.includes(a.id) ||
          allChars.some((c) => c.accountId === a.id),
      );
      this.meta.directory = {
        mode,
        q,
        online,
        next: r.page?.nextCursor || "",
        ids: more
          ? [...new Set([...old.ids, ...chars.map((c) => c.id)])]
          : chars.map((c) => c.id),
        accountIds: more
          ? [...new Set([...old.accountIds, ...acc.map((a) => a.id)])]
          : acc.map((a) => a.id),
      };
      this.patch({
        characters: allChars,
        accounts: merge(keepAcc, acc, (a) => a.id),
      });
      await this.partial([
        ...(mode === "characters"
          ? acc
              .filter((a) => a.name === a.id)
              .map((a) => async () => {
                const { data } = await this.http.get(
                  `/api/v1/accounts/${segment(a.id)}`,
                  signal,
                );
                if (signal.aborted) return;
                this.patch({
                  accounts: merge(
                    this.state.accounts,
                    [accountDTO(data, a)],
                    (x) => x.id,
                  ),
                });
              })
          : []),
        // Counts come with the directory; only visible wallets need supplements.
        ...(mode === "accounts" && this.meta.features["currency.read"]
          ? acc.map((a) => async () => {
              // 账号注册了但从没进过游戏时，游戏服没有存档行，这个接口会 404。
              // 那是正常数据现状，不该把整页变成红色错误条 —— 跳过即可，
              // 列表里点券一格保持「—」，其余账号照常显示。
              try {
                const { data } = await this.http.get(
                  `/api/v1/accounts/${segment(a.id)}/currency`,
                  signal,
                );
                if (signal.aborted) return;
                this.patch({
                  accounts: this.state.accounts.map((x) =>
                    x.id === a.id
                      ? {
                          ...x,
                          points: safeNumber(data.balance),
                          rawPoints: data.balance,
                        }
                      : x,
                  ),
                });
              } catch (e) {
                // 还没有游戏存档（404）：保持空值，不算故障。
                // 其它故障（仓储抖动、超时）要冒出去，让列表保持、只重试这一个钱包。
                if (!(e instanceof ApiError && e.status === 404)) throw e;
              }
            })
          : []),
        ...(mode === "characters" ? [() => this.presence(signal)] : []),
      ]);
    }
  }
  async resolveSelection(selection: Selection) {
    this.selected = selection;
    let chars = this.state.characters;
    for (const id of selection.accounts) {
      const { data } = await this.http.get<DTO[]>(
        `/api/v1/accounts/${segment(id)}/characters`,
      );
      chars = merge(
        chars,
        (data || []).map((v) =>
          characterDTO(
            v,
            chars.find((c) => c.id === String(v.characterId)),
          ),
        ),
        (c) => c.id,
      );
    }
    for (const id of selection.characters) {
      if (!chars.some((c) => c.id === id)) {
        const { data } = await this.http.get(
          `/api/v1/characters/${segment(id)}`,
        );
        chars.push(characterDTO(data.character));
      }
    }
    if (this.selected === selection)
      this.patch({
        characters: merge(this.state.characters, chars, (c) => c.id),
      });
    return chars.filter(
      (c) =>
        selection.accounts.includes(c.accountId) ||
        selection.characters.includes(c.id),
    );
  }
  async presence(signal?: AbortSignal) {
    try {
      const { data } = await this.http.get("/api/v1/presence", signal);
      const ids = new Set(data.characterIds);
      this.patch({
        characters: this.state.characters.map((c) => ({
          ...c,
          online: ids.has(c.id),
        })),
      });
    } catch (e) {
      if ((e as Error).name === "AbortError") throw e;
      this.patch({
        characters: this.state.characters.map((c) => ({ ...c, online: null })),
      });
    }
  }
  async select(id: string) {
    this.http.cancelReads();
    this.controllers.forEach((c) => c.abort());
    const signal = this.signal("selection");
    this.current = id;
    this.state.items = [];
    this.state.mails = [];
    this.meta.resources = {};
    this.meta.inventory = { tab: "bag", next: {}, pvf: "", loading: false };
    this.meta.quests = [];
    this.meta.error = "";
    this.publish();
    await this.character(id, false);
    if (!signal.aborted && this.current === id) await this.presence(signal);
  }
  async character(id = this.current, withBalances = true) {
    if (!id) return;
    const signal = this.signal("character");
    const { data } = await this.http.get(
      `/api/v1/characters/${segment(id)}`,
      signal,
    );
    let c = characterDTO(
      data.character,
      this.state.characters.find((x) => x.id === id),
    );
    if (data.online !== "unknown")
      c.online = data.online === true || data.online === "online";
    let a =
      this.state.accounts.find((x) => x.id === c.accountId) ||
      accountDTO(
        (
          await this.http.get(
            `/api/v1/accounts/${segment(c.accountId)}`,
            signal,
          )
        ).data,
      );
    if (signal.aborted || id !== this.current) return;
    this.patch({
      characters: merge(this.state.characters, [c], (x) => x.id),
      accounts: merge(this.state.accounts, [a], (x) => x.id),
    });
    if (!withBalances) return;
    const reads: [string, string][] = [
      ["gold", `characters/${segment(id)}/gold`],
      ["currency", `accounts/${segment(c.accountId)}/currency`],
    ];
    const resources: Record<string, DTO> = {};
    await this.partial(
      reads.map(([name, path]) => async () => {
        if (this.meta.features[name + ".read"]) {
          const { data } = await this.http.get(`/api/v1/${path}`, signal);
          if (signal.aborted || id !== this.current) return;
          resources[name] = data;
          if (name === "gold") c.gold = safeNumber(data.balance);
          else
            a = {
              ...a,
              points: safeNumber(data.balance),
              rawPoints: data.balance,
            };
        }
      }),
      () => this.character(id),
    );
    if (signal.aborted || id !== this.current) return;
    const latest = this.state.characters.find((x) => x.id === id);
    c = {
      ...c,
      sp: latest?.sp ?? c.sp,
      tp: latest?.tp ?? c.tp,
      job:
        latest && latest.jobCode === c.jobCode && latest.growType === c.growType
          ? latest.job
          : c.job,
    };
    this.meta.resources = { ...this.meta.resources, ...resources };
    this.patch({
      characters: merge(this.state.characters, [c], (x) => x.id),
      accounts: merge(this.state.accounts, [a], (x) => x.id),
    });
  }
  async enter(section: Section, refresh = false) {
    this.sectionId = section;
    this.meta.error = "";
    this.publish();
    if (!this.meta.authenticated) return;
    if (refresh && section === "inventory")
      await this.inventory(this.meta.inventory.tab as InventoryTab);
    else if (refresh && section === "mail")
      await this.partial([() => this.mailbox(), () => this.tasks()]);
    else if (refresh && section === "quests")
      await this.quests(this.meta.questFilter.status, this.meta.questFilter.q);
    else if (refresh && section === "gm")
      await this.partial([
        () => this.growth(),
        () => this.tasks(), () => this.history(),
      ]);
    else if (refresh && section === "benefits") await this.benefits();
    else if (refresh && section === "activities") await this.activities();
    else if (refresh && section === "anti-cheat") { this.meta.resources.moderationRefresh = { revision: Number(this.meta.resources.moderationRefresh?.revision || 0) + 1 }; this.publish(); }
    else if (refresh && section === "query") { this.meta.resources.dashboardRefresh = { revision: Number(this.meta.resources.dashboardRefresh?.revision || 0) + 1 }; this.publish(); }
    else if (refresh && section === "settings") await this.hub();
    else if (refresh && section === "system") await this.systemSettings();
  }
  async inventory(tab: InventoryTab, more = false) {
    if (!this.current) return;
    const id = this.current,
      c = this.state.characters.find((c) => c.id === id)!;
    if (!c) return;
    const signal = this.signal("inventory");
    const same = this.meta.inventory.tab === tab;
    const previous = more && same ? this.state.items : [];
    const cursors = more && same ? this.meta.inventory.next : {};
    this.meta.inventory = { tab, next: {}, pvf: "", loading: true };
    if (!more) this.state.items = [];
    this.publish();
    try {
      let items: Item[] = [...previous],
        next: Record<string, string> = {},
        pvf = "";
      await this.partial(
        containers[tab].map((container) => async () => {
          if (more && !cursors[container]) return;
          const { data, page } = await this.http.get(
            query(`/api/v1/characters/${segment(id)}/inventory`, {
              container,
              limit: 100,
              cursor: cursors[container],
            }),
            signal,
          );
          if (signal.aborted || id !== this.current) return;
          if (pvf && pvf !== data.pvfChecksum)
            throw new Error("PVF 已更新，请刷新背包");
          pvf = data.pvfChecksum;
          const rows = (data.items || []).filter(
            (v: DTO) =>
              tab !== "emblems" ||
              /emblem/i.test(v.tag || "") ||
              v.category === "徽章",
          );
          items = merge(
            items,
            rows.map((v: DTO) => itemDTO({ ...v, pvfChecksum: pvf }, c, tab)),
            (i) => i.key,
          );
          if (page?.nextCursor) next[container] = page.nextCursor;
          this.patch({ items: [...items] });
        }),
        () => this.inventory(tab),
      );
      if (signal.aborted || id !== this.current) return;
      this.meta.inventory = { tab, next, pvf, loading: false };
      this.patch({ items });
    } finally {
      if (!signal.aborted) {
        this.meta.inventory.loading = false;
        this.publish();
      }
    }
  }
  async item(key: string) {
    const i = this.state.items.find((i) => i.key === key);
    if (!i?.remote) return;
    const id = this.current;
    const signal = this.signal("item");
    const { data } = await this.http.get(
      `/api/v1/characters/${segment(id)}/inventory/${segment(i.remote.container)}/${i.slot}/options`,
      signal,
    );
    if (
      signal.aborted ||
      this.current !== id ||
      !this.state.items.some((x) => x.key === key)
    )
      return;
    const c = this.state.characters.find((c) => c.id === id)!;
    const item = itemDTO(data.item, c, i.tab);
    item.remote!.options = data;
    const equipment = data.configuration?.equipment;
    if (equipment) {
      item.level = equipment.minimumLevel;
      item.enhance = equipment.currentUpgradeLevel;
      item.amplify = equipment.currentAmplifyType;
      item.forge = equipment.currentForgingLevel;
    }
    item.remote!.relatedRevision = data.item.relatedRevision;
    item.version = i.version + 1;
    this.patch({
      items: this.state.items.map((x) => (x.key === key ? item : x)),
    });
  }
  async mailbox(more = false) {
    if (!this.current) return;
    const id = this.current,
      signal = this.signal("mailbox");
    const { data, page } = await this.http.get<DTO[]>(
      query(`/api/v1/characters/${segment(id)}/mailbox`, {
        limit: 30,
        cursor: more ? this.meta.mailNext : undefined,
      }),
      signal,
    );
    if (signal.aborted || id !== this.current) return;
    this.meta.mailNext = page?.nextCursor || "";
    this.patch({
      mails: merge(
        more ? this.state.mails : [],
        (data || []).map((v) => ({
          id: v.mailId,
          characterId: id,
          title: v.title,
          body: "",
          sender: v.sender,
          gold: safeNumber(v.gold),
          items: [],
          createdAt: v.createdAt,
          claimed: v.claimed,
        })),
        (m) => m.id,
      ),
    });
  }
  async mail(id: string) {
    const c = this.current;
    const { data } = await this.http.get(
      `/api/v1/characters/${segment(c)}/mailbox/${segment(id)}`,
    );
    if (this.current !== c) return;
    this.patch({
      mails: this.state.mails.map((m) =>
        m.id === id
          ? {
              ...m,
              body: data.body,
              items: (data.attachments || []).map((a: DTO) => ({
                id: a.itemId,
                name: a.name || a.itemId,
                count: safeNumber(a.count),
                enhance: 0,
              })),
            }
          : m,
      ),
    });
  }
  async quests(status = "active", q = "", more = false) {
    if (!this.current && status !== "catalog") return;
    this.meta.questFilter = { status, q };
    const id = this.current,
      signal = this.signal("quests"),
      path =
        status === "catalog"
          ? "/api/v1/quests"
          : `/api/v1/characters/${segment(id)}/quests`;
    const { data, page } = await this.http.get(
      query(path, {
        state: status === "catalog" ? undefined : status,
        q: status === "catalog" ? q : undefined,
        limit: 100,
        cursor: more ? this.meta.questNext : undefined,
      }),
      signal,
    );
    if (signal.aborted || id !== this.current) return;
    const states =
      more || status === "catalog"
        ? { ...this.state.questStates[id] }
        : ({} as Record<string, string>);
    const rows = (data.quests || []).map((v: DTO) => {
      if (status !== "catalog") states[v.questId] = v.status || "unstarted";
      return {
        id: v.questId,
        name: v.name || `任务 ${v.questId}`,
        chapter: v.grade || "其他",
        kind: v.grade || "任务",
        level: v.levelMin,
      };
    });
    this.meta.quests = merge(
      more ? this.meta.quests : [],
      rows,
      (q: any) => q.id,
    );
    this.meta.questNext = page?.nextCursor || "";
    this.meta.questPVF = data.pvfChecksum;
    this.patch({ questStates: { [id]: states } });
  }
  /** 加载物品分类计数（装备部位 / 堆叠物分段 / 可选职业）。 */
  async itemCategories() {
    const signal = this.signal("item-categories");
    const { data } = await this.http.get("/api/v1/items/categories", signal);
    if (signal.aborted) return;
    this.meta.resources.itemCategories = data;
    this.publish();
  }
  async catalog(q: string, more = false, batchSize = 300, filters: CatalogFilters = emptyCatalogFilters) {
    q = q.trim();
    if (![300, 500, 1000].includes(batchSize)) throw new Error("查询数量无效");
    // 筛选条件一变，上一轮的 nextCursor 就不能再用。
    const filterKey = catalogFilterKey(filters);
    if (more && (this.meta.catalogQuery !== q || this.meta.catalogFilterKey !== filterKey || !this.meta.catalogNext)) return;
    const signal = this.signal("catalog");
    if (!more) {
      this.meta.catalog = [];
      this.meta.catalogNext = "";
      this.meta.catalogTotal = 0;
    }
    this.meta.catalogQuery = q;
    this.meta.catalogFilterKey = filterKey;
    this.meta.catalogLoading = true;
    this.publish();
    const c = this.state.characters.find(c => c.id === this.current) || ({ id: "", accountId: "" } as Character);
    const seenCursors = new Set<string>();
    try {
      for (let scanned = 0; scanned < batchSize; scanned += 100) {
        const cursor = this.meta.catalogNext;
        if (seenCursors.has(cursor)) throw new Error("物品查询未能继续，请重新搜索");
        seenCursors.add(cursor);
        const { data, page } = await this.http.get<DTO>(query("/api/v1/items", {
          q, limit: 100, cursor: cursor || undefined, ...catalogFilterParams(filters),
        }), signal);
        if (signal.aborted) return;
        this.meta.catalog = merge(this.meta.catalog, (data.items || [])
          .filter((v: DTO) => !v.invalid)
          .map((v: DTO) => itemDTO({ ...v, minimumLevel: v.minLevel, slot: 0,
            container: "catalog", itemId: v.itemId ?? v.id, count: "1" }, c, "bag")), x => x.id);
        this.meta.catalogNext = page?.nextCursor || "";
        this.meta.catalogTotal = data.total ?? this.meta.catalog.length;
        this.publish();
        if (!this.meta.catalogNext) break;
      }
    } finally {
      if (this.controllers.get("catalog")?.signal === signal) {
        this.meta.catalogLoading = false;
        this.publish();
      }
    }
  }
  async library(q: string, kind: string, more = false) {
    const signal = this.signal("library");
    const previous = this.meta.resources.library;
    const { data, page } = await this.http.get(
      query("/api/v1/items", {
        q,
        kind,
        limit: 50,
        cursor: more ? previous?.next : undefined,
      }),
      signal,
    );
    if (signal.aborted) return;
    this.meta.resources.library = {
      ...data,
      q,
      kind,
      next: page?.nextCursor || "",
      items: merge(
        more ? previous?.items || [] : [],
        data.items || [],
        (v: DTO) => v.itemId,
      ),
    };
    this.publish();
  }
  async libraryItem(id: string) {
    const signal = this.signal("libraryItem");
    this.meta.resources.libraryItem = { loading: true, id };
    this.publish();
    try {
      const { data } = await this.http.get(
        `/api/v1/items/${segment(id)}`,
        signal,
      );
      if (signal.aborted) return;
      this.meta.resources.libraryItem = { ...data, id };
    } finally {
      if (!signal.aborted) {
        this.meta.resources.libraryItem.loading = false;
        this.publish();
      }
    }
  }
  async qqBindingSettings(signal?:AbortSignal) {return (await this.http.get("/api/v1/anti-cheat/qq/settings",signal)).data;}
  async saveQQBindingSettings(settings:{enabled:boolean;allowBinding:boolean;groups:string[];revision:number}) {return await this.http.post("/api/v1/anti-cheat/qq/settings",settings);}
  async ipRanges(signal?:AbortSignal) { return (await this.http.get("/api/v1/anti-cheat/ip-ranges",signal)).data; }
  async previewIPRange(target:string) { return (await this.http.get(query("/api/v1/anti-cheat/ip-ranges/preview",{target}))).data; }
  async createIPRange(input:{target:string;reason:string;expiresAt:string|null;requestId:string}) { return (await this.http.post("/api/v1/anti-cheat/ip-ranges",input)).data; }

  // ---- 魔法封印 ----
  async magicSealCatalog() {
    const { data } = await this.http.get<any>("/api/v1/magic-seal/catalog");
    return data as { options: { id: number; name: string; graded: boolean }[]; grades: Record<string, [number, number]>; maxCount: number };
  }
  async magicSealSlots(characterId: string) {
    const { data } = await this.http.get<any>(`/api/v1/characters/${characterId}/inventory?container=equipment&limit=64`);
    const rows = (data?.items ?? []) as any[];
    return rows.filter((r) => r.itemId && Number(r.itemId) > 0).map((r) => ({
      slot: Number(r.slot), itemId: String(r.itemId), name: String(r.name ?? ""),
    }));
  }
  async magicSealState(characterId: string, container: string, slot: number, all = false) {
    const suffix = all ? "?all=1" : "";
    const { data } = await this.http.get<any>(
      `/api/v1/characters/${characterId}/magic-seal/${container}/${slot}${suffix}`,
    );
    return data;
  }
  async magicSealSave(characterId: string, body: any) {
    const { data } = await this.http.post<any>(`/api/v1/characters/${characterId}/magic-seal-operations`, body);
    return data;
  }
  async releaseIPRange(id:string) { return (await this.http.post(`/api/v1/anti-cheat/ip-ranges/${encodeURIComponent(id)}/release`,{confirm:true})).data; }
  async changeQQBinding(change:{accountId:string;qq:string;revision:number;action:"enable"|"disable"|"delete";requestId:string}) { return await this.http.post("/api/v1/anti-cheat/qq/bindings",change); }
  async qqBindings(search:string,offset:number,signal?:AbortSignal) {return (await this.http.get(query("/api/v1/anti-cheat/qq/bindings",{search,offset}),signal)).data;}
  async moderation(resource: "account-stats" | "clears" | "accounts" | "bans", params: Record<string,string|number|undefined>, signal?: AbortSignal) {
    return (await this.http.get(query(`/api/v1/anti-cheat/${resource}`,params),signal)).data;
  }
  async banTargets(account:string) {return (await this.http.get<import("../moderation").BanTargets>("/api/v1/anti-cheat/ban-targets/"+encodeURIComponent(account))).data;}
  async changeBan(change: import("../moderation").BanChange) {
    return await this.http.post<import("../moderation").Ban>("/api/v1/anti-cheat/bans",change,change.requestId);
  }
  // 金币寄售托底收购：配置存在网关侧（data/gold_consign_buyback.json），
  // 不放进 meta.resources —— 它不是「本服覆盖表」，读写都直连 v1 端点。
  async goldConsignBuyback() {
    const signal = this.signal("gold-consign-buyback");
    const { data } = await this.http.get("/api/v1/hot-update/gold-consign-buyback", signal);
    if (signal.aborted) return;
    return data;
  }
  async goldConsignBuybackUpdate(body: unknown) {
    const key = crypto.randomUUID();
    const { data } = await this.http.post("/api/v1/hot-update/gold-consign-buyback", body, key);
    return data;
  }
  async hotUpdate() {
    const signal = this.signal("hot-update");
    const { data } = await this.http.get("/api/v1/hot-update", signal);
    if (signal.aborted) return;
    this.meta.resources.hotUpdate = data;
    this.publish();
  }
  async hotUpdateSell(body: {
    itemId: number;
    sellGold: number;
    clear?: boolean;
  }) {
    const key = crypto.randomUUID();
    const { data } = await this.http.post("/api/v1/hot-update/sell", body, key);
    this.meta.resources.hotUpdate = {
      ...this.meta.resources.hotUpdate,
      ...(data as DTO),
    };
    this.publish();
    return data;
  }
  async hotUpdateUpgrade(body: {
    mode: string;
    level: number;
    /** 百分比（0–100）。服务端按 十万分比 = percent × 1000 换算后落库。 */
    successPercent?: number;
    /** 旧的十万分比入参，仅为兼容保留。 */
    weight?: number;
    clear?: boolean;
  }) {
    const key = crypto.randomUUID();
    const { data } = await this.http.post(
      "/api/v1/hot-update/upgrade",
      body,
      key,
    );
    this.meta.resources.hotUpdate = {
      ...this.meta.resources.hotUpdate,
      ...(data as DTO),
    };
    this.publish();
    return data;
  }
  async hotUpdateEpic(body: {
    characterId: number;
    rateMultiplier: number;
    clear?: boolean;
  }) {
    const key = crypto.randomUUID();
    const { data } = await this.http.post(
      "/api/v1/hot-update/epic-rate",
      body,
      key,
    );
    this.meta.resources.hotUpdate = {
      ...this.meta.resources.hotUpdate,
      ...(data as DTO),
    };
    this.publish();
    return data;
  }
  /**
   * 设置**深渊稀有度表**覆盖（整张 `[basis of rarity dicision]`，按百分比录入）。
   *
   * 与 `hotUpdateEpic`（时空裂缝的倍率）是两件事。这里决定深渊每次命中落在哪个
   * 稀有度：每行 6 个百分比（普通/高级/稀有/神器/史诗/传说），整行和为 100，
   * 行号 = 深渊档位 - 1。后端换算成 PVF 那套 1..1000000 的累积上界。
   *
   * 写完后重新拉一次列表：POST 只回 count，不刷新会看到旧值。
   */
  async hotUpdateAbyssRarity(body: {
    scopeType: "global" | "account" | "character";
    scopeId?: string;
    rows?: number[][];
    clear?: boolean;
  }) {
    const key = crypto.randomUUID();
    await this.http.post("/api/v1/hot-update/abyss-rarity", body, key);
    return this.hotUpdate();
  }
  async hotUpdateMagicBox(body: {
    boxItemId: number;
    groups: { itemId: number; weight: number; count: number }[];
    clear?: boolean;
  }) {
    const key = crypto.randomUUID();
    const { data } = await this.http.post(
      "/api/v1/hot-update/magic-box",
      body,
      key,
    );
    this.meta.resources.hotUpdate = {
      ...this.meta.resources.hotUpdate,
      ...(data as DTO),
    };
    this.publish();
    return data;
  }
  async activities() {
    const signal = this.signal("activities");
    const { data } = await this.http.get("/api/v1/activities", signal);
    if (signal.aborted) return;
    this.meta.resources.activities = data;
    this.publish();
  }
  async pvfMode(mode?: "disk" | "memory") {
    const signal = this.signal("pvfMode");
    const data = mode
      ? await this.http.post("/api/v1/settings/pvf", { mode })
      : (await this.http.get("/api/v1/settings/pvf", signal)).data;
    if (signal.aborted) return;
    this.meta.resources.pvfMode = data;
    this.publish();
  }
  /** PVF 版本一致性：GM 侧 / 游戏服 / 网关期望 三方对比。 */
  async pvfStatus() {
    const signal = this.signal("pvfStatus");
    const { data } = await this.http.get("/api/v1/pvf/status", signal);
    if (signal.aborted) return;
    this.meta.resources.pvfStatus = data;
    this.publish();
  }
  /** 启动「从服务端同步 PVF」（后台任务，几分钟）。 */
  async pvfSyncStart() {
    const { data } = await this.http.post("/api/v1/pvf/sync", {});
    this.meta.resources.pvfSync = data;
    this.publish();
  }
  /** 查询同步进度。 */
  async pvfSyncStatus() {
    const signal = this.signal("pvfSync");
    const { data } = await this.http.get("/api/v1/pvf/sync", signal);
    if (signal.aborted) return;
    this.meta.resources.pvfSync = data;
    this.publish();
  }
  async systemSettings(enabled?: boolean) {
    const signal = this.signal("systemSettings");
    const data = enabled === undefined
      ? (await this.http.get<{carbonMode:boolean}>("/api/v1/settings/system", signal)).data
      : await this.http.post<{carbonMode:boolean}>("/api/v1/settings/system", {carbonMode:enabled});
    if (!signal.aborted) { this.meta.systemSettings = data; this.publish(); }
  }
  async premium() {
    const id = this.current, c = this.state.characters.find(c => c.id === id);
    if (!c || !this.meta.features["premium.read"]) return;
    const signal = this.signal("premium");
    const {data} = await this.http.get(`/api/v1/accounts/${segment(c.accountId)}/premium`, signal);
    if (signal.aborted || this.current !== id) return;
    this.meta.resources.premium = data;
    this.publish();
  }
  async balances(names = ["gold", "currency"]) {
    const id = this.current, c = this.state.characters.find(c => c.id === id);
    if (!c) return;
    const signal = this.signal("balances");
    await Promise.all(names.map(async name => {
      if (!this.meta.features[name + ".read"]) return;
      const path = name === "gold" ? `characters/${segment(id)}/gold` : `accounts/${segment(c.accountId)}/currency`;
      const {data} = await this.http.get(`/api/v1/${path}`, signal);
      if (signal.aborted || this.current !== id) return;
      this.meta.resources[name] = data;
      if (name === "gold") this.patch({characters:this.state.characters.map(c => c.id === id ? {...c, gold:safeNumber(data.balance)} : c)});
      else this.patch({accounts:this.state.accounts.map(a => a.id === c.accountId ? {...a, points:safeNumber(data.balance), rawPoints:data.balance} : a)});
    }));
  }
  async growth(names = ["level", "skillPoints", "profession", "adventure"]) {
    if (!this.current) return;
    const id = this.current,
      signal = this.signal("growth");
    let c = this.state.characters.find((c) => c.id === id)!;
    await this.partial(
      [
        ["level", "level"],
        ["skillPoints", "skill-points"],
        ["profession", "profession"],
        ["adventure", "adventure-name"],
      ].filter(([name]) => names.includes(name)).map(([name, path]) => async () => {
        if (!this.meta.features[name + ".read"]) return;
        const { data } = await this.http.get(
          name === "adventure" ? `/api/v1/accounts/${segment(c.accountId)}/${path}` : `/api/v1/characters/${segment(id)}/${path}`,
          signal,
        );
        if (signal.aborted || id !== this.current) return;
        this.meta.resources[name === "adventure" ? "adventureName" : name] = data;
        if (name === "level") {
          c = { ...c, level: data.balance.level };
        }
        if (name === "skillPoints") {
          c = { ...c, sp: data.balance.bonusSp, tp: data.balance.bonusTp };
          this.patch({
            characters: this.state.characters.map((x) =>
              x.id === id ? { ...x, sp: c.sp, tp: c.tp } : x,
            ),
          });
        }
        if (name === "profession") {
          this.meta.jobsRaw = data.jobs;
          this.meta.jobs = (data.jobs || []).flatMap((j: DTO) =>
            (j.choices || []).map((g: DTO) => ({
              value: `${j.job}:${g.growType}`,
              label: g.name || j.name,
            })),
          );
          const choice = this.meta.jobs.find(
            (j) => j.value === `${data.balance.job}:${data.balance.growType}`,
          );
          c = {
            ...c,
            job: choice?.label || c.job,
            jobCode: String(data.balance.job),
            growType: data.balance.growType,
          };
        }
      }),
      () => this.growth(names),
    );
    if (!signal.aborted && id === this.current)
      this.patch({
        characters: this.state.characters.map((x) =>
          x.id === id
            ? {
                ...x,
                level: c.level,
                sp: c.sp,
                tp: c.tp,
                job: c.job,
                jobCode: c.jobCode,
                growType: c.growType,
              }
            : x,
        ),
      });
  }
  async benefits(more = false) {
    const signal = this.signal("benefits");
    if (!this.meta.features["benefits.write"]) return;
    const { data, page } = await this.http.get<DTO[]>(
      query("/api/v1/benefits", {
        limit: 30,
        cursor: more ? this.meta.benefitNext : undefined,
      }),
      signal,
    );
    if (signal.aborted) return;
    this.meta.benefitNext = page?.nextCursor || "";
    this.patch({
      benefits: merge(
        more ? this.state.benefits : [],
        (data || []).map((v) => {
          const names: string[] = v.reward.itemNames || [];
          const items = (v.reward.attachments || []).map(
            (a: DTO, index: number) => ({
              id: String(a.itemId ?? ""),
              name: names[index] || "",
              count: Number(a.count || 0),
            }),
          );
          const autoNew = v.autoNewCharacters !== false;
          const autoExisting = v.autoExistingCharacters !== false;
          return {
            id: v.id,
            name: v.reward.title,
            gold: v.reward.gold,
            cera: v.reward.cera,
            items,
            grantScope: v.scope,
            enabled: v.enabled,
            audience: autoNew && autoExisting
              ? ("all" as const)
              : autoNew
                ? ("new" as const)
                : ("existing" as const),
            recipients: [],
            revision: v.revision,
            scopeLabel: v.scope === "account" ? "每账号一次" : "每角色一次",
            rewardSummary: [
              v.reward.cera
                ? `点券 ${Number(v.reward.cera).toLocaleString()}`
                : "",
              v.reward.gold
                ? `金币 ${Number(v.reward.gold).toLocaleString()}`
                : "",
              ...items.map(
                (item: { id: string; name: string; count: number }) =>
                  `${item.name || item.id} × ${item.count}`,
              ),
            ]
              .filter(Boolean)
              .join("；"),
          };
        }),
        (b) => b.id,
      ),
    });
  }

  async tasks(more = false) {
    const signal = this.signal("tasks");
    if (!this.meta.features["tasks.read"]) return;
    const { data, page } = await this.http.get<DTO[]>(
      query("/api/v1/tasks", {
        limit: 30,
        cursor: more ? this.meta.taskNext : undefined,
      }),
      signal,
    );
    if (signal.aborted) return;
    this.meta.taskNext = page?.nextCursor || "";
    this.meta.resources.tasks = {
      rows: merge(
        more ? this.meta.resources.tasks?.rows || [] : [],
        data || [],
        (v: DTO) => v.id,
      ),
    };
    this.patch({
      receipts: merge(
        more
          ? this.state.receipts
          : this.state.receipts.filter((r) => r.kind !== "mail"),
        (data || []).map((v) => ({
          id: v.id,
          kind: "mail",
          target: `${v.total} 个角色`,
          summary: `${v.reward.title} · 已发 ${v.sent} / ${v.total}${v.failed ? ` · 失败 ${v.failed}` : ""} · ${v.state === "preview" ? "待确认" : v.state === "completed" ? "已完成" : v.state === "failed" ? "待重试" : "处理中"}`,
          at: v.createdAt,
          details: v,
        })),
        (r) => r.id,
      ),
    });
  }
  async history(more = false) {
    const id = this.current,
      c = this.state.characters.find((c) => c.id === id);
    if (!c) return;
    const signal = this.signal("history");
    const base = `/api/v1/characters/${segment(id)}`;
    const account = `/api/v1/accounts/${segment(c.accountId)}`;
    const routes = [
      ["inventory.write", `${base}/inventory-operations`, "物品"],
      ["inventory.write", `${account}/inventory-operations`, "账号物品"],
      ["gold.write", `${base}/gold-operations`, "金币"],
      ["currency.write", `${account}/currency-adjustments`, "点券"],
      ["level.write", `${base}/level-operations`, "等级"],
      ["characters.rename", `${base}/rename-operations`, "角色改名"],
      ["adventure.read", `${account}/adventure-rename-operations`, "冒险团改名"],
      ["profession.write", `${base}/profession-operations`, "职业"],
      ["skillPoints.write", `${base}/skill-point-operations`, "SP / TP"],
      ["quests.write", `${base}/quest-operations`, "任务"],
      ["mailbox.write", `${base}/mailbox-operations`, "邮箱"],
    ];
    const cursors: Record<string, string> = {};
    const rows: State["receipts"] = [];
    await this.partial(
      routes.map(([feature, path, label]) => async () => {
        if (
          !this.meta.features[feature] ||
          (more && !this.meta.historyNext[path])
        )
          return;
        const { data, page } = await this.http.get<DTO[]>(
          query(path, {
            limit: 20,
            cursor: more ? this.meta.historyNext[path] : undefined,
          }),
          signal,
        );
        if (page?.nextCursor) cursors[path] = page.nextCursor;
        for (const v of data || [])
          rows.push({
            id: `${label}:${v.requestId}`,
            kind: v.kind || label,
            target: label,
            summary: `${label} · ${v.reason || "管理操作"}${typeof v.before === "string" ? ` · ${v.before} → ${v.after}` : ""}`,
            at: v.createdAt,
            details: v,
          });
      }),
      () => this.history(),
    );
    if (signal.aborted || this.current !== id) return;
    this.meta.historyNext = cursors;
    this.patch({
      receipts: merge(
        more
          ? this.state.receipts
          : this.state.receipts.filter((r) => r.kind === "mail"),
        rows,
        (r) => r.id,
      ).sort((a, b) => b.at.localeCompare(a.at)),
    });
  }
  async hub() {
    try {
      const data = await this.http.raw<DTO>(
        "/api/v1/hub/state",
        "GET",
        undefined,
        undefined,
        this.signal("hub"),
      );
      this.meta.hub = data;
      this.meta.hubError = "";
      const sources = data.sources || [];
      this.patch({
        sources: {
          download: sources[0]?.endpoint || "",
          gameHost: data.published?.profile?.GameHost || "",
          gamePort: data.published?.profile?.BootstrapPort || 0,
        },
      });
      await this.hubNews(data.newsPage?.offset ?? this.meta.hubNewsOffset ?? 0, this.meta.hubNewsQuery ?? "");
    } catch (e) {
      if ((e as Error).name === "AbortError") return;
      this.meta.hubError = (e as Error).message;
      if (e instanceof ApiError && e.status === 401) this.meta.hub = undefined;
      this.publish();
    }
  }
  async hubNews(offset = 0, q = ""): Promise<void> {
    const hub = this.meta.hub;
    if (!hub) return;
    const signal = this.signal("hub-news");
    let page: DTO;
    if (hub.newsManager) {
      page = await this.http.raw<DTO>(`/api/v1/hub/news?${new URLSearchParams({offset:String(offset),limit:"20",q})}`, "GET", undefined, undefined, signal);
      if (page.rows.length === 0 && offset > 0) return this.hubNews(Math.max(0,offset-20),q);
    } else {
      const rows = (hub.published?.news || []).map((n: DTO,i:number)=>({...n,id:String(i)}));
      page = {rows, total:rows.length, archiveTotal:rows.length, offset:0, next:-1, revision:hub.newsRevision};
    }
    signal.throwIfAborted();
    hub.newsPage = page; hub.newsRevision = page.revision;
    this.meta.hubNewsOffset = page.offset; this.meta.hubNewsQuery = q;
    this.patch({news:[
      ...JSON.parse(sessionStorage.getItem("purplemagic-news-drafts-v1") || "[]"),
      ...page.rows.map((n:DTO)=>({...n,format:n.format || "text",sourceRevision:page.revision,published:true})),
    ]});
  }
  async prepare(command: Command, selection: Selection) {
    if (this.meta.busy) return;
    this.archivePending();
    this.persistPending();
    this.meta.busy = true;
    this.meta.error = "";
    this.publish();
    try {
      this.meta.pending = await prepareOperation(this, command, selection);
      this.persistPending();
    } finally {
      this.meta.busy = false;
      this.publish();
    }
  }
  cancel() {
    if (this.meta.busy) throw new Error("操作正在执行，可先收起查看其他页面");
    this.archivePending();
    this.persistPending();
  }
  dismissPending() {
    const p = this.meta.pending;
    if (!p) return;
    if (p.confirmed && this.meta.busy) {
      p.hidden = true;
      this.persistPending();
    } else if (!this.meta.busy) this.cancel();
  }
  openPending(id = this.meta.pending?.id || this.meta.operationHistory[0]?.id) {
    if (!id) return;
    if (this.meta.pending?.id !== id) {
      if (this.meta.busy) return;
      const p = this.meta.operationHistory.find(old => old.id === id);
      if (!p) return;
      this.archivePending();
      this.meta.operationHistory = this.meta.operationHistory.filter(old => old.id !== id);
      this.meta.pending = p;
    }
    if (!this.meta.pending) return;
    this.meta.pending.hidden = false;
    this.persistPending();
  }
  canRepreviewQuests() {
    const p = this.meta.pending;
    return !!p?.rejected &&
      ["revision_conflict", "pvf_conflict", "character_online"].includes(p.errorCode || "") &&
      p.steps.some((s) => !s.done) &&
      p.steps.every((s) => /\/quest-operations$/.test(s.path));
  }
  canRepreviewInventory() {
    const p = this.meta.pending;
    return !!p?.rejected && !p.completed && p.steps.length === 1 && !p.steps[0].done &&
      p.steps[0].path.endsWith("/inventory-operations") &&
      ["plan_expired", "plan_conflict", "character_online"].includes(p.errorCode || "");
  }
  async repreviewInventory(id = this.meta.pending?.id) {
    const p = this.meta.pending;
    if (!p || p.id !== id || this.meta.busy || !this.canRepreviewInventory()) return;
    this.meta.busy = true;
    this.publish();
    try {
      const step = p.steps[0];
      const { planToken: _, ...body } = step.body;
      // Keep the reviewed item revisions and values. A changed item requires a fresh edit.
      const preview = await this.http.post(step.path + "/preview", body);
      const nextID = crypto.randomUUID();
      if (p.error && this.meta.error === p.error) this.meta.error = "";
      this.meta.pending = { ...p, id: nextID, createdAt: new Date().toISOString(),
        steps: [{ ...step, id: nextID + "-0", body: { ...body, planToken: preview.planToken },
          result: preview.receipt, attempted: false, refreshed: false }],
        inventoryForceAvailable: preview.forceAvailable === true,
        confirmed: false, rejected: false, hidden: false, error: undefined, errorCode: undefined };
      this.persistPending();
    } finally {
      this.meta.busy = false;
      this.publish();
    }
  }
  async repreviewQuests(id = this.meta.pending?.id) {
    const p = this.meta.pending;
    if (!p || p.id !== id || this.meta.busy || !this.canRepreviewQuests()) return;
    this.meta.busy = true;
    this.publish();
    try {
      const steps = [];
      for (const step of p.steps) {
        if (step.done) { steps.push(step); continue; }
        const preview = await this.http.post(step.path + "/preview", step.body);
        steps.push({ ...step, id: crypto.randomUUID(), result: preview,
          body: { ...step.body, revision: preview.revision, pvfChecksum: preview.pvfChecksum } });
      }
      p.steps = steps;
      p.confirmed = false;
      p.rejected = false;
      p.hidden = false;
      p.error = p.errorCode = undefined;
      this.persistPending();
    } finally {
      this.meta.busy = false;
      this.publish();
    }
  }
  async confirm(id = this.meta.pending?.id) {
    const p = this.meta.pending;
    if (!p || p.id !== id || p.completed || p.rejected || this.meta.busy) return;
    this.meta.busy = true;
    p.confirmed = true;
    p.error = undefined;
    p.errorCode = undefined;
    this.persistPending();
    try {
      await executeOperation(this, p);
      p.completed = true;
      if (p.draftId) {
        const drafts = JSON.parse(
          sessionStorage.getItem("purplemagic-news-drafts-v1") || "[]",
        );
        sessionStorage.setItem(
          "purplemagic-news-drafts-v1",
          JSON.stringify(drafts.filter((n: DTO) => n.id !== p.draftId)),
        );
      }
      this.persistPending();
    } catch (e) {
      p.error = (e as Error).message;
      p.errorCode = e instanceof ApiError ? e.code : undefined;
      p.rejected =
        e instanceof ApiError && [400, 403, 404, 409, 422].includes(e.status);
      this.persistPending();
      throw e;
    } finally {
      this.meta.busy = false;
      this.publish();
    }
    await refreshOperation(this, p);
  }
}
