import { useEffect, useRef, useState } from "react";
import { RefreshCw, Save, Trash2, Zap } from "lucide-react";
import { useLive } from "../api/context";
import { Empty, Pill, type PageProps } from "../ui";
import "../hot-update.css";

// 本服深渊**实际只有 A 档（难度 1）**：运营 2026-11-09 实测确认没有 B 档了。
// 只渲染这一行 —— 多出来的行配了也不会被用到（服务端按 tier 取行，取不到就回落 PVF）。
// 真要再出现 B 档，把这个常量改回 2 即可（服务端本来就支持 1..8 行）。
const ABYSS_TIER_COUNT = 1;

const abyssTierLabel = (index: number) => {
  if (index === 0) return "A 档（难度 1）";
  if (index === 1) return "B 档（难度 2）";
  return `第 ${index + 1} 档 · 不生效`;
};

/** 库里的模式名是 reinforce / amplify（旧记录可能存的是中文），面板统一显示中文。 */
const upgradeModeLabel = (mode: string) => {
  const key = (mode || "").trim().toLowerCase();
  if (key === "reinforce" || key === "强化") return "强化";
  if (key === "amplify" || key === "增幅") return "增幅";
  return mode || "未知";
};

/**
 * 成功率显示成百分比。percent 由服务端按十万分比/1000 算好；
 * 拿不到（旧响应）就按 weight/1000 兜底，绝不按万分比画——那会差一个数量级。
 */
const upgradePercentLabel = (percent?: number, weight?: number) => {
  const value = typeof percent === "number"
    ? percent
    : typeof weight === "number"
      ? weight / 1000
      : undefined;
  if (value === undefined || !Number.isFinite(value)) return "—";
  return `${Number(value.toFixed(3))}%`;
};

type HotUpdateData = {
  sell?: Record<string, number>;
  upgrade?: Record<string, number>;
  /** 强化/增幅成功率的百分比视图（服务端按 十万分比/1000 换算好），键同 upgrade。 */
  upgradePercent?: Record<string, number>;
  epicRate?: Record<string, number>;
  abyssRarity?: Record<string, number[][]>;
  /** 作用域键 → 可读名称（账号名/角色名），由网关解析；查不到的键不出现。 */
  abyssRarityNames?: Record<string, string>;
  magicBox?: Record<string, { itemId: number; weight: number; count: number }[]>;
};

export function HotUpdatePage({ state, character, notify }: PageProps) {
  const live = useLive();
  // 顶栏已经选好的角色，这里直接复用，不再让运营手抄一遍角色 ID。
  // 仍然允许手改（给别的角色单独设值），只是默认值跟着顶栏走。
  const currentCharacterId = character?.id ?? "";
  const currentCharacterLabel = character?.name
    ? `${character.name}（${character.id}）`
    : currentCharacterId || "未选择角色";
  // 账号维度同样直接复用顶栏：当前角色所属账号。账号 ID（本部署是 dnf:10002）
  // 运营记不住，手抄必错，所以默认就填好、只在切到「账号」时重置一次。
  const currentAccountId = character?.accountId ?? "";
  const currentAccountName = state.accounts.find((a) => a.id === currentAccountId)?.name ?? "";
  const currentAccountLabel = currentAccountId
    ? (currentAccountName ? `${currentAccountName}（${currentAccountId}）` : currentAccountId)
    : "未选择账号";
  const data = (live
    ? (state.api?.resources.hotUpdate as HotUpdateData | undefined)
    : undefined) as HotUpdateData | undefined;
  const canRead = !live || !!state.api?.features["hot-update.read"];
  const canWrite = !live || !!state.api?.features["hot-update.write"];
  // features 是服务端能力表；没有 hot-update.read 就表示这版 GM/游戏服
  // 根本没接后端。不要在能力未知时发请求，否则只会拿到兜底 404「接口不存在」。
  const backendMissing = !!state.api && !state.api.features["hot-update.read"];
  const busy = !!state.api?.busy;
  const [q, setQ] = useState("");

  useEffect(() => {
    if (!live || !canRead) return;
    void live.guard(() => live.hotUpdate());
    return () => live.cancelScope("hot-update");
  }, [live, canRead]);

  // ── 出售价 ──
  const [sellItem, setSellItem] = useState("");
  const [sellGold, setSellGold] = useState("");
  // ── 强化/增幅 ──
  const [upgradeMode, setUpgradeMode] = useState("强化");
  const [upgradeLevel, setUpgradeLevel] = useState("");
  const [upgradePercent, setUpgradePercent] = useState("");
  // ── 史诗掉率 ──
  const [epicCharacter, setEpicCharacter] = useState(currentCharacterId);
  const [epicRate, setEpicRate] = useState("");
  // ── 深渊稀有度表（整张 [basis of rarity dicision]，按百分比） ──
  // 默认值 = 90CN 现行 PVF：10 / 20 / 5 / 61.5 / 3.5 / 0（普通/高级/稀有/神器/史诗/传说）。
  // 有当前角色时默认就按「角色」维度，ID 预填，少两步操作。
  const [abyssScope, setAbyssScope] = useState<"global" | "account" | "character">(
    currentCharacterId ? "character" : "global",
  );
  const [abyssScopeId, setAbyssScopeId] = useState(currentCharacterId);
  // 预填值只是编辑起点（取自 90CN 11-08 版 PVF 的实测读数），
  // 真值以「读取当前爆率」从游戏服 PVF 读回来的为准 —— 别把它当权威。
  const [abyssRows, setAbyssRows] = useState<number[][]>(() => [[39, 50, 5, 5, 1, 0]]);
  // 上一次「读取当前爆率」的来源说明（路径 + 文件时间），显示在表格下方。
  const [abyssSource, setAbyssSource] = useState("");
  // ── 魔盒 ──
  const [boxItem, setBoxItem] = useState("");
  const [boxGroups, setBoxGroups] = useState("");

  const sellRows = Object.entries(data?.sell || {})
    .filter(([k]) => k.includes(q.trim()))
    .map(([item, gold]) => ({ item, gold }));
  const upgradeRows = Object.entries(data?.upgrade || {})
    .filter(([k]) => k.includes(q.trim()))
    .map(([key, weight]) => {
      const [mode, level] = key.split(":");
      return { mode, level, weight, percent: data?.upgradePercent?.[key] };
    });
  const epicRows = Object.entries(data?.epicRate || {})
    .filter(([k]) => k.includes(q.trim()))
    .map(([character, rate]) => ({ character, rate }));
  // 顶栏换角色时，只在「还是上一次自动填的值」时才跟随，避免覆盖运营手输的 ID。
  const followedCharacterId = useRef(currentCharacterId);
  useEffect(() => {
    const id = character?.id ?? "";
    if (!id || id === followedCharacterId.current) return;
    const previous = followedCharacterId.current;
    followedCharacterId.current = id;
    setEpicCharacter((value) => (value === "" || value === previous ? id : value));
    setAbyssScopeId((value) => (value === "" || value === previous ? id : value));
    setAbyssScope((value) => (value === "character" ? "character" : value));
  }, [character?.id]);

  const abyssRarityRows = Object.entries(data?.abyssRarity || {}).map(
    ([scope, rows]) => ({ scope, rows, name: data?.abyssRarityNames?.[scope] || "" }),
  );
  const boxRows = Object.entries(data?.magicBox || {})
    .filter(([k]) => k.includes(q.trim()))
    .map(([box, groups]) => ({ box, groups }));

  // 百分比 → PVF 那套累积上界（×10000），只用于展示对照，真换算在服务端做。
  const abyssCumulative = (row: number[]) => {
    let cumulative = 0;
    return row.map((value) => {
      cumulative += Number.isFinite(value) ? value : 0;
      return Math.round((cumulative * 1000000) / 100);
    });
  };
  const abyssRowSum = (row: number[]) =>
    row.reduce((total, value) => total + (Number.isFinite(value) ? value : 0), 0);
  // 固定 A/B 两档，不提供增删：本服深渊只有这两档，删掉 B 档等于把难度 2 打回 PVF。
  // 用派生值兜底，即使状态里只剩 1 行也始终渲染两行。
  const abyssRowsFixed = (() => {
    const rows = abyssRows.slice(0, ABYSS_TIER_COUNT).map((row) => [...row]);
    while (rows.length < ABYSS_TIER_COUNT) {
      rows.push([...(rows[rows.length - 1] ?? [10, 20, 5, 61.5, 3.5, 0])]);
    }
    return rows;
  })();

  // ---- 金币寄售托底收购 ----------------------------------------------------
  // 配置存在网关侧（data/gold_consign_buyback.json），不是本服的覆盖表，
  // 所以不走 meta.resources，单独拉一次。
  type BuybackConfig = {
    enabled: boolean;
    dryRun: boolean;
    goldCeraPer500k: number;
    goldBuyPriceMult: number;
    graceSeconds: number;
    scanIntervalSeconds: number;
    goldMaxBuyPerScan: number;
    dailyPerAccountLimit: number;
  };
  const buybackDefaults: BuybackConfig = {
    enabled: false,
    dryRun: true,
    goldCeraPer500k: 100,
    goldBuyPriceMult: 1,
    graceSeconds: 300,
    scanIntervalSeconds: 60,
    goldMaxBuyPerScan: 10,
    dailyPerAccountLimit: 10,
  };
  const [buyback, setBuyback] = useState<BuybackConfig>(buybackDefaults);
  const [buybackRevision, setBuybackRevision] = useState(0);
  const [buybackLoaded, setBuybackLoaded] = useState(false);

  useEffect(() => {
    if (!live || !canRead) return;
    let alive = true;
    void live
      .goldConsignBuyback()
      .then((env: unknown) => {
        if (!alive) return;
        const e = env as { revision?: number; config?: Partial<BuybackConfig> } | undefined;
        if (e?.config) setBuyback((prev) => ({ ...prev, ...e.config }));
        setBuybackRevision(e?.revision ?? 0);
        setBuybackLoaded(true);
      })
      .catch(() => {
        if (alive) setBuybackLoaded(true);
      });
    return () => {
      alive = false;
      // 与其他页面一致：卸载时把这条 scope 的请求取消掉，
      // 否则切页后仍有一次在途请求（虽然 alive 已经挡住 setState）。
      live.cancelScope("gold-consign-buyback");
    };
  }, [live, canRead]);

  const buybackNumber = (key: keyof BuybackConfig) => (
    <input
      type="number"
      value={String(buyback[key])}
      onChange={(e) => setBuyback((prev) => ({ ...prev, [key]: Number(e.target.value) }))}
    />
  );

  async function run(action: () => Promise<unknown> | undefined, success: string) {
    try {
      await action();
      notify(success);
      // 列表是服务端真源：改完必须重拉，否则界面还显示改之前的值。
      // 刷新失败不影响"已保存"这个结论，所以单独兜住。
      if (live) {
        try {
          await live.hotUpdate();
        } catch {
          /* 列表刷新失败不覆盖保存结果 */
        }
      }
    } catch (e) {
      notify((e as Error).message);
    }
  }

  /**
   * 读游戏服 PVF 里**当前实际生效**的稀有度分布，填进表单。
   *
   * 为什么不从 GM 侧 PVF 读：那两份文件不是同一份（2026-11-09 实测稀有度表就不同），
   * 读 GM 那份会给出错的"当前爆率"。接口走 /api/v1/pvf/abyss-rarity，
   * 由持有 PVF 的 GMService 读**游戏服**那份文件。
   */
  async function loadCurrentAbyssRarity() {
    if (!live) return;
    try {
      const { data } = await live.http.get("/api/v1/pvf/abyss-rarity?force=1");
      const rows = ((data?.rows || []) as number[][]).filter((row) => Array.isArray(row) && row.length);
      if (!rows.length) {
        notify("没读到稀有度表");
        return;
      }
      setAbyssRows(rows.slice(0, ABYSS_TIER_COUNT).map((row) => [...row]));
      const mtime = typeof data?.mtime === "string" ? new Date(data.mtime).toLocaleString("zh-CN") : "";
      const source = `${String(data?.path || "游戏服 PVF")}${mtime ? `（文件时间 ${mtime}）` : ""}`;
      setAbyssSource(source);
      notify(`已读取当前爆率：${source}`);
    } catch (e) {
      notify(e instanceof Error ? e.message : "读取当前爆率失败");
    }
  }

  return (
    <div className="motion-section hot-update-page">
      <div className="hot-update-head glass">
        <div className="hot-update-title">
          <Zap size={19} />
          <div>
            <strong>游戏数值热更新</strong>
            <span>改库后 1 秒内对在线玩家生效，不重启游戏服务、不动 PVF 文件。</span>
          </div>
        </div>
        {live && (
          <button
            className="secondary"
            disabled={busy || !canRead}
            onClick={() => void live.guard(() => live.hotUpdate())}
          >
            <RefreshCw size={15} />
            刷新
          </button>
        )}
      </div>

      {backendMissing && (
        <div className="card hot-update-card" role="status">
          <strong>当前服务端未接入游戏数值热更新</strong>
          <p className="muted" style={{ marginBottom: 0 }}>
            这版 GM 服务没有注册 <code>/api/v1/hot-update</code>，游戏服也没有对应的运行态覆盖入口。
            为避免误操作，本页的读取和写入已全部禁用，不会再请求该接口。
          </p>
        </div>
      )}

      <div className="hot-update-toolbar">
        <input
          className="search"
          placeholder="搜索物品 / 角色 / 盒子编号"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </div>

      <div className="hot-update-grid">
        {/* 出售价 */}
        <section className="card hot-update-card">
          <header>
            <h3>物品出售价</h3>
            <Pill tone="purple">pvf_override</Pill>
          </header>
          <p className="muted">覆盖玩家把物品卖给 NPC 时回收的金币数。</p>
          <div className="hot-form">
            <label>
              物品 ID
              <input
                value={sellItem}
                onChange={(e) => setSellItem(e.target.value)}
                placeholder="例如 2600014"
                inputMode="numeric"
              />
            </label>
            <label>
              出售价（金币）
              <input
                value={sellGold}
                onChange={(e) => setSellGold(e.target.value)}
                placeholder="例如 100000"
                inputMode="numeric"
              />
            </label>
            <button
              className="primary"
              disabled={busy || !canWrite || !sellItem}
              onClick={() =>
                run(
                  () =>
                    live?.hotUpdateSell({
                      itemId: Number(sellItem),
                      sellGold: Number(sellGold || 0),
                    }),
                  "出售价已设置，1 秒内生效",
                )
              }
            >
              <Save size={14} />
              设置
            </button>
            <button
              className="secondary"
              disabled={busy || !canWrite || !sellItem}
              onClick={() =>
                run(
                  () =>
                    live?.hotUpdateSell({
                      itemId: Number(sellItem),
                      sellGold: 0,
                      clear: true,
                    }),
                  "出售价覆盖已清除",
                )
              }
            >
              <Trash2 size={14} />
              清除
            </button>
          </div>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>物品 ID</th>
                  <th>出售价</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {sellRows.map((row) => (
                  <tr key={row.item}>
                    <td>{row.item}</td>
                    <td>{Number(row.gold).toLocaleString()}</td>
                    <td>
                      <button
                        className="text-button"
                        disabled={busy || !canWrite}
                        onClick={() =>
                          run(
                            () =>
                              live?.hotUpdateSell({
                                itemId: Number(row.item),
                                sellGold: 0,
                                clear: true,
                              }),
                            "已清除",
                          )
                        }
                      >
                        清除
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!sellRows.length && (
            <Empty title="暂无出售价覆盖" detail="设置后显示在这里。" />
          )}
        </section>

        {/* 强化/增幅 */}
        <section className="card hot-update-card">
          <header>
            <h3>强化 / 增幅成功率</h3>
            <Pill tone="purple">upgrade_success_override</Pill>
          </header>
          <p className="muted">覆盖指定等级的成功率，按<b>百分比</b>填写（100000 十万分比 = 100%，换算由服务端完成）。</p>
          <div className="hot-form">
            <label>
              模式
              <select
                value={upgradeMode}
                onChange={(e) => setUpgradeMode(e.target.value)}
              >
                <option value="强化">强化</option>
                <option value="增幅">增幅</option>
              </select>
            </label>
            <label>
              目标等级
              <input
                value={upgradeLevel}
                onChange={(e) => setUpgradeLevel(e.target.value)}
                placeholder="例如 12"
                inputMode="numeric"
              />
            </label>
            <label>
              成功率（%）
              <input
                value={upgradePercent}
                onChange={(e) => setUpgradePercent(e.target.value)}
                placeholder="例如 10 = 10%"
                inputMode="decimal"
              />
            </label>
            <button
              className="primary"
              disabled={busy || !canWrite || !upgradeLevel || !upgradePercent.trim()}
              onClick={() =>
                run(
                  () =>
                    live?.hotUpdateUpgrade({
                      mode: upgradeMode,
                      level: Number(upgradeLevel),
                      successPercent: Number(upgradePercent),
                    }),
                  "成功率已设置，1 秒内生效",
                )
              }
            >
              <Save size={14} />
              设置
            </button>
            <button
              className="secondary"
              disabled={busy || !canWrite || !upgradeLevel}
              onClick={() =>
                run(
                  () =>
                    live?.hotUpdateUpgrade({
                      mode: upgradeMode,
                      level: Number(upgradeLevel),
                      weight: 0,
                      clear: true,
                    }),
                  "成功率覆盖已清除",
                )
              }
            >
              <Trash2 size={14} />
              清除
            </button>
          </div>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>模式</th>
                  <th>等级</th>
                  <th>成功率</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {upgradeRows.map((row) => (
                  <tr key={`${row.mode}:${row.level}`}>
                    <td>{upgradeModeLabel(row.mode)}</td>
                    <td>+{row.level}</td>
                    <td>{upgradePercentLabel(row.percent, row.weight)}</td>
                    <td>
                      <button
                        className="text-button"
                        disabled={busy || !canWrite}
                        onClick={() =>
                          run(
                            () =>
                              live?.hotUpdateUpgrade({
                                mode: row.mode,
                                level: Number(row.level),
                                weight: 0,
                                clear: true,
                              }),
                            "已清除",
                          )
                        }
                      >
                        清除
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!upgradeRows.length && (
            <Empty title="暂无成功率覆盖" detail="设置后显示在这里。" />
          )}
        </section>

        {/* 史诗掉率 */}
        <section className="card hot-update-card">
          <header>
            <h3>角色史诗掉率</h3>
            <Pill tone="purple">epic_rate_override</Pill>
          </header>
          <p className="muted">
            按角色覆盖史诗掉率倍率，1.0 = 原倍率。默认已填入顶栏当前角色
            <b>{currentCharacterLabel}</b>，需要给别的角色设值可直接改 ID。
          </p>
          <div className="hot-form">
            <label>
              角色 ID
              <input
                value={epicCharacter}
                onChange={(e) => setEpicCharacter(e.target.value)}
                placeholder="例如 77"
                inputMode="numeric"
              />
            </label>
            <label>
              倍率
              <input
                value={epicRate}
                onChange={(e) => setEpicRate(e.target.value)}
                placeholder="例如 2.0"
              />
            </label>
            <button
              className="primary"
              disabled={busy || !canWrite || !epicCharacter}
              onClick={() =>
                run(
                  () =>
                    live?.hotUpdateEpic({
                      characterId: Number(epicCharacter),
                      rateMultiplier: Number(epicRate || 1),
                    }),
                  "史诗掉率已设置，1 秒内生效",
                )
              }
            >
              <Save size={14} />
              设置
            </button>
            <button
              className="secondary"
              disabled={busy || !canWrite || !epicCharacter}
              onClick={() =>
                run(
                  () =>
                    live?.hotUpdateEpic({
                      characterId: Number(epicCharacter),
                      rateMultiplier: 1,
                      clear: true,
                    }),
                  "史诗掉率覆盖已清除",
                )
              }
            >
              <Trash2 size={14} />
              清除
            </button>
          </div>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>角色 ID</th>
                  <th>倍率</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {epicRows.map((row) => (
                  <tr key={row.character}>
                    <td>{row.character}</td>
                    <td>{Number(row.rate).toFixed(2)}×</td>
                    <td>
                      <button
                        className="text-button"
                        disabled={busy || !canWrite}
                        onClick={() =>
                          run(
                            () =>
                              live?.hotUpdateEpic({
                                characterId: Number(row.character),
                                rateMultiplier: 1,
                                clear: true,
                              }),
                            "已清除",
                          )
                        }
                      >
                        清除
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!epicRows.length && (
            <Empty title="暂无史诗掉率覆盖" detail="设置后显示在这里。" />
          )}
        </section>

        {/* 深渊稀有度表（整张 [basis of rarity dicision]） */}
        <section className="card hot-update-card">
          <header>
            <h3>深渊稀有度表</h3>
            <Pill tone="purple">abyss_rarity_table_override</Pill>
          </header>
          <p className="muted">
            替换 PVF <code>[basis of rarity dicision]</code>，决定深渊每次命中落在哪个稀有度。
            按<b>百分比</b>填写，每行必须合计 100%，服务端自动换算成 1–1000000 的累积上界。
            行号 = 深渊档位：<b>第 1 行是 A 档（难度 1）、第 2 行是 B 档（难度 2）</b>，
            本服深渊只有这两档，多配的行不会生效。<b>全局</b>对全部角色生效，
            账号/角色维度只对该对象生效且优先级更高（角色 &gt; 账号 &gt; 全局 &gt; PVF）。
            掉几件、抽几次仍按 PVF，这里只管稀有度分布。
          </p>
          <p className="muted">
            当前角色：<b>{currentCharacterLabel}</b>
            {currentAccountId && (
              <>
                {" "}· 所属账号：<b>{currentAccountLabel}</b>
              </>
            )}
            {currentCharacterId && abyssScope === "character" && abyssScopeId !== currentCharacterId && (
              <button
                className="text-button"
                disabled={busy || !canWrite}
                onClick={() => setAbyssScopeId(currentCharacterId)}
              >
                用当前角色
              </button>
            )}
            {currentAccountId && abyssScope === "account" && abyssScopeId !== currentAccountId && (
              <button
                className="text-button"
                disabled={busy || !canWrite}
                onClick={() => setAbyssScopeId(currentAccountId)}
              >
                用当前账号
              </button>
            )}
          </p>
          <div className="hot-form">
            <label>
              维度
              <select
                value={abyssScope}
                onChange={(e) => {
                  const next = e.target.value as "global" | "account" | "character";
                  setAbyssScope(next);
                  // 切维度时把 ID 直接填成顶栏当前对象，省掉"去查账号 ID"这一步。
                  if (next === "account" && currentAccountId) setAbyssScopeId(currentAccountId);
                  if (next === "character" && currentCharacterId) setAbyssScopeId(currentCharacterId);
                }}
              >
                <option value="global">全局</option>
                <option value="account">账号</option>
                <option value="character">角色</option>
              </select>
            </label>
            {abyssScope !== "global" && (
              <label>
                {abyssScope === "account"
                  ? `账号 ID${currentAccountId ? "（默认当前账号）" : ""}`
                  : `角色 ID${currentCharacterId ? "（默认当前角色）" : ""}`}
                <input
                  value={abyssScopeId}
                  onChange={(e) => setAbyssScopeId(e.target.value)}
                  placeholder={abyssScope === "account" ? "例如 dnf:10002" : "例如 2（角色 ID）"}
                />
              </label>
            )}
          </div>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>档位</th>
                  <th>普通%</th>
                  <th>高级%</th>
                  <th>稀有%</th>
                  <th>神器%</th>
                  <th>史诗%</th>
                  <th>传说%</th>
                  <th>合计</th>
                  <th>累积上界（换算后）</th>
                </tr>
              </thead>
              <tbody>
                {abyssRowsFixed.map((row, rowIndex) => {
                  const sum = abyssRowSum(row);
                  const sumOk = Math.abs(sum - 100) <= 0.01;
                  return (
                    <tr key={rowIndex}>
                      <td
                        style={
                          rowIndex >= ABYSS_TIER_COUNT
                            ? { color: "#e5484d", fontWeight: 600 }
                            : undefined
                        }
                      >
                        {abyssTierLabel(rowIndex)}
                      </td>
                      {row.map((value, column) => (
                        <td key={column}>
                          <input
                            className="hot-cell-input"
                            value={value}
                            inputMode="decimal"
                            onChange={(e) =>
                              setAbyssRows((rows) => {
                                const next = rows
                                  .slice(0, ABYSS_TIER_COUNT)
                                  .map((row) => [...row]);
                                while (next.length < ABYSS_TIER_COUNT) {
                                  next.push([
                                    ...(next[next.length - 1] ?? [10, 20, 5, 61.5, 3.5, 0]),
                                  ]);
                                }
                                next[rowIndex] = next[rowIndex].map((cell, cellIndex) =>
                                  cellIndex === column ? Number(e.target.value) : cell,
                                );
                                return next;
                              })
                            }
                          />
                        </td>
                      ))}
                      <td style={{ color: sumOk ? undefined : "#e5484d", fontWeight: sumOk ? undefined : 600 }}>
                        {sum.toFixed(2)}%
                      </td>
                      <td className="muted">{abyssCumulative(row).join(" / ")}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {abyssSource && (
            <p className="muted">当前爆率来源：<b>{abyssSource}</b></p>
          )}
          <div className="hot-form">
            <button
              className="secondary"
              disabled={busy || !canRead}
              title="从游戏服 PVF 读取当前实际生效的分布，填进上面的表格"
              onClick={() => void loadCurrentAbyssRarity()}
            >
              <RefreshCw size={14} />
              读取当前爆率
            </button>
            <button
              className="primary"
              disabled={busy || !canWrite || (abyssScope !== "global" && !abyssScopeId.trim())}
              onClick={() => {
                // ★ 校验必须在提交前做：和不是 100 落库后，玩家会按"多出来的那部分
                //   永远抽不到"的方式运行，表面看只是"爆率不太对"，极难联想到配置。
                for (let index = 0; index < abyssRowsFixed.length; index++) {
                  const sum = abyssRowSum(abyssRowsFixed[index]);
                  if (Math.abs(sum - 100) > 0.01) {
                    notify(`第 ${index + 1} 档百分比合计是 ${sum.toFixed(2)}%，必须等于 100%`);
                    return;
                  }
                  if (abyssRowsFixed[index].some((value) => !Number.isFinite(value) || value < 0 || value > 100)) {
                    notify(`第 ${index + 1} 档有非法数值（必须在 0–100 之间）`);
                    return;
                  }
                }
                void run(
                  () =>
                    live?.hotUpdateAbyssRarity({
                      scopeType: abyssScope,
                      scopeId: abyssScope === "global" ? "" : abyssScopeId.trim(),
                      rows: abyssRowsFixed,
                    }),
                  "深渊稀有度表已保存，1 秒内生效",
                );
              }}
            >
              <Save size={14} />
              保存
            </button>
            <button
              className="secondary"
              disabled={busy || !canWrite || (abyssScope !== "global" && !abyssScopeId.trim())}
              onClick={() =>
                run(
                  () =>
                    live?.hotUpdateAbyssRarity({
                      scopeType: abyssScope,
                      scopeId: abyssScope === "global" ? "" : abyssScopeId.trim(),
                      clear: true,
                    }),
                  abyssScope === "global" ? "全局配置已清除，恢复按 PVF" : "该对象配置已清除",
                )
              }
            >
              <Trash2 size={14} />
              清除
            </button>
          </div>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>作用域</th>
                  <th>各档分布</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {abyssRarityRows.map((entry) => {
                  // 只按**第一个**冒号切分：账号 ID 本身可能带冒号（如 dnf:10002），
                  // 全拆会把 ID 截断成 "dnf"，清除时也会发错对象。
                  const separator = entry.scope.indexOf(":");
                  const scopeType = separator < 0 ? entry.scope : entry.scope.slice(0, separator);
                  const scopeId = separator < 0 ? "" : entry.scope.slice(separator + 1);
                  // 名称解析不到就明说「未找到」：填错的 ID 一眼能看出来，
                  // 而不是被一个假的序号盖过去。
                  const scopeLabel = scopeType === "global"
                    ? "全局"
                    : `${scopeType === "account" ? "账号" : "角色"} ${entry.name || `${scopeId}（未找到）`}`;
                  return (
                    <tr key={entry.scope}>
                      <td>{scopeLabel}</td>
                      <td className="muted">
                        {entry.rows
                          .map(
                            (row, index) =>
                              `第${index + 1}档 ${row.map((v) => `${v}%`).join(" / ")}`,
                          )
                          .join("；")}
                      </td>
                      <td>
                        <button
                          className="text-button"
                          disabled={busy || !canWrite}
                          onClick={() =>
                            run(
                              () =>
                                live?.hotUpdateAbyssRarity({
                                  scopeType:
                                    scopeType === "global"
                                      ? "global"
                                      : scopeType === "account"
                                        ? "account"
                                        : "character",
                                  scopeId,
                                  clear: true,
                                }),
                              "已清除",
                            )
                          }
                        >
                          清除
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {!abyssRarityRows.length && (
            <Empty title="暂无深渊稀有度表配置" detail="没有配置时完全按 PVF。" />
          )}
        </section>

        {/* 魔盒 */}
        <section className="card hot-update-card">
          <header>
            <h3>魔盒奖励</h3>
            <Pill tone="purple">magic_box_override</Pill>
          </header>
          <p className="muted">
            按盒子整组替换奖励清单与权重（赛丽亚的幸运 = 2682272）。
          </p>
          <div className="hot-form">
            <label>
              盒子物品 ID
              <input
                value={boxItem}
                onChange={(e) => setBoxItem(e.target.value)}
                placeholder="例如 2682272"
                inputMode="numeric"
              />
            </label>
            <label className="wide">
              奖励组（JSON）
              <textarea
                rows={4}
                value={boxGroups}
                onChange={(e) => setBoxGroups(e.target.value)}
                placeholder={'[{"itemId":2600014,"weight":60,"count":2}]'}
              />
            </label>
            <button
              className="primary"
              disabled={busy || !canWrite || !boxItem}
              onClick={() => {
                let groups: { itemId: number; weight: number; count: number }[];
                try {
                  groups = JSON.parse(boxGroups || "[]");
                } catch {
                  notify("奖励组 JSON 格式无效");
                  return;
                }
                void run(
                  () =>
                    live?.hotUpdateMagicBox({
                      boxItemId: Number(boxItem),
                      groups,
                    }),
                  "魔盒奖励已设置，1 秒内生效",
                );
              }}
            >
              <Save size={14} />
              设置
            </button>
            <button
              className="secondary"
              disabled={busy || !canWrite || !boxItem}
              onClick={() =>
                run(
                  () =>
                    live?.hotUpdateMagicBox({
                      boxItemId: Number(boxItem),
                      groups: [],
                      clear: true,
                    }),
                  "魔盒覆盖已清除",
                )
              }
            >
              <Trash2 size={14} />
              清除
            </button>
          </div>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>盒子 ID</th>
                  <th>奖励条目</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {boxRows.map((row) => (
                  <tr key={row.box}>
                    <td>{row.box}</td>
                    <td className="muted">
                      {row.groups
                        .map(
                          (g) =>
                            `#${g.itemId}×${g.count}（${g.weight}%）`,
                        )
                        .join("、")}
                    </td>
                    <td>
                      <button
                        className="text-button"
                        disabled={busy || !canWrite}
                        onClick={() =>
                          run(
                            () =>
                              live?.hotUpdateMagicBox({
                                boxItemId: Number(row.box),
                                groups: [],
                                clear: true,
                              }),
                            "已清除",
                          )
                        }
                      >
                        清除
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!boxRows.length && (
            <Empty title="暂无魔盒覆盖" detail="设置后显示在这里。" />
          )}
        </section>

        {/* 金币寄售托底收购 */}
        <section className="card hot-update-card">
          <header>
            <h3>金币寄售托底收购</h3>
            <Pill tone="purple">gold-consign-buyback</Pill>
          </header>
          <p className="muted">
            玩家挂单的「每百万点券价」低于阈值且挂满宽限期，系统按<strong>挂单价</strong>
            拍下：金币销毁、卖家收代币券。改完 10 秒内服务端生效。
          </p>
          <div className="hot-form">
            <label>
              总开关
              <select
                value={buyback.enabled ? "on" : "off"}
                onChange={(e) => setBuyback((p) => ({ ...p, enabled: e.target.value === "on" }))}
              >
                <option value="off">关闭（不扫也不收）</option>
                <option value="on">开启</option>
              </select>
            </label>
            <label>
              干跑模式
              <select
                value={buyback.dryRun ? "on" : "off"}
                onChange={(e) => setBuyback((p) => ({ ...p, dryRun: e.target.value === "on" }))}
              >
                <option value="on">只打候选日志（推荐先跑一天）</option>
                <option value="off">真正执行回收</option>
              </select>
            </label>
            <label>
              汇率锚点（点券 / 50 万金币）
              {buybackNumber("goldCeraPer500k")}
            </label>
            <label>
              收购阈值倍数（1 = 按基准价或更低收）
              {buybackNumber("goldBuyPriceMult")}
            </label>
            <label>
              宽限期（秒，挂单后多久才允许回收）
              {buybackNumber("graceSeconds")}
            </label>
            <label>
              扫描间隔（秒）
              {buybackNumber("scanIntervalSeconds")}
            </label>
            <label>
              每轮最多回收（单）
              {buybackNumber("goldMaxBuyPerScan")}
            </label>
            <label>
              每账号每日上限（次）
              {buybackNumber("dailyPerAccountLimit")}
            </label>
          </div>
          <p className="muted">
            当前 100 万金币的基准价 = <strong>{(buyback.goldCeraPer500k * 2).toFixed(0)} 点券</strong>
            {buyback.goldCeraPer500k > 0
              ? `（约 ${(1_000_000 / (buyback.goldCeraPer500k * 2)).toFixed(0)} 金币/点券）`
              : ""}
            ，网关 revision {buybackRevision}
            {buybackLoaded ? "" : "（读取中…）"}
          </p>
          <div className="hot-actions">
            <button
              className="primary"
              disabled={busy || !canWrite || !buybackLoaded}
              onClick={() =>
                run(
                  () =>
                    live?.goldConsignBuybackUpdate(buyback).then((env: unknown) => {
                      const e = env as { revision?: number } | undefined;
                      if (typeof e?.revision === "number") setBuybackRevision(e.revision);
                      return env;
                    }),
                  "金币寄售回收配置已写入网关，服务端 10 秒内生效",
                )
              }
            >
              <Save size={15} />
              保存
            </button>
            <button
              className="secondary"
              disabled={busy || !canRead}
              onClick={() =>
                run(
                  () =>
                    live?.goldConsignBuyback().then((env: unknown) => {
                      const e = env as { revision?: number; config?: Partial<BuybackConfig> } | undefined;
                      if (e?.config) setBuyback((prev) => ({ ...prev, ...e.config }));
                      if (typeof e?.revision === "number") setBuybackRevision(e.revision);
                      return env;
                    }),
                  "已从网关重新读取",
                )
              }
            >
              <RefreshCw size={15} />
              重新读取
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}
