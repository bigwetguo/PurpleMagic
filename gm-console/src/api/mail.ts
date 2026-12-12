import type { ConsoleAPI } from "./console";
import type { Attachment, Command, Selection } from "../domain";
import type { DTO, Pending, Step } from "./model";
import { ApiError, segment } from "./http";
import { itemExpirationLabel } from "../item-expiration";

/** 服务端 grant-options 的装备能力块，字段见网关 gmGrantOptionsCapability。 */
type GrantEquipment = {
  maxUpgradeLevel?: number;
  canUpgrade?: boolean;
  canAmplify?: boolean;
  canForge?: boolean;
  maxForgingLevel?: number;
};

/**
 * 把附件上填的强化/增幅/锻造整理成服务端 options，并按能力位当场校验。
 *
 * 校验放在提交前而不是等预览失败：面板上有三个框，填了却发不出去最费时间。
 * 服务端仍会按同一口径再校验一遍（两层必须报同一个规则）。
 */
export function mailGrantOptions(a: Attachment, grant: DTO): DTO {
  const equipment = (grant.equipment || {}) as GrantEquipment;
  const reinforce = Math.trunc(a.enhance || 0);
  const amplifyType = Math.trunc(a.amplify || 0);
  const forgingLevel = Math.trunc(a.forge || 0);
  const maxUpgrade = equipment.maxUpgradeLevel ?? 31;
  if (reinforce < 0 || reinforce > maxUpgrade) throw new Error(`${a.name} 的强化等级须为 0–${maxUpgrade}`);
  if (amplifyType > 0 && !equipment.canAmplify) throw new Error(`${a.name} 不支持增幅`);
  if (amplifyType < 0 || amplifyType > 4) throw new Error(`${a.name} 的增幅类型须为 0–4`);
  if (forgingLevel > 0 && !equipment.canForge) throw new Error(`${a.name} 不支持锻造`);
  const maxForge = equipment.maxForgingLevel ?? 0;
  if (forgingLevel < 0 || forgingLevel > maxForge) throw new Error(`${a.name} 的锻造等级须为 0–${maxForge}`);
  return { reinforce, amplifyType, forgingLevel, expireDays: 0, equipmentQuality: "default" };
}

// Stop starting work after an error, but drain already-started requests before
// returning. Results keep attachment order regardless of response order.
export async function mapMailBatch<T, R>(rows: T[], run: (row: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(rows.length);
  let cursor = 0, failed = false, error: unknown;
  await Promise.all(Array.from({ length: Math.min(4, rows.length) }, async () => {
    while (!failed && cursor < rows.length) {
      const index = cursor++;
      try { out[index] = await run(rows[index], index); }
      catch (e) { failed = true; error ??= e; }
    }
  }));
  if (failed) throw error;
  return out;
}

export async function prepareMail(api: ConsoleAPI, command: Extract<Command, {kind: "mail"}>, selection: Selection, p: Pending) {
  if (!command.title.trim()) throw new Error("请填写邮件标题");
  for (const a of command.items) {
    if (!/^[1-9][0-9]*$/.test(a.id) || !Number.isSafeInteger(a.count) || a.count < 1 || a.count > 2147483647)
      throw new Error("请核对物品 ID 与数量");
  }
  const recipients = await api.resolveSelection(selection);
  if (!recipients.length) throw new Error("请先选择收件人");
  const targets = recipients.map(c => ({ accountId: c.accountId, characterId: c.id }));
  const owners = new Map(recipients.map(c => [c.id, c.accountId]));
  p.target = `${recipients.length} 个收件角色`;
  // 每件道具各自取一次能力位：能不能强化/增幅、能不能锻造、锻造上限多少都由服务端
  // 说了算（装备才支持强化与增幅，且只有武器可锻）。原先只取第一件的选项、后几件
  // 硬编码 amplifyType/forgingLevel = 0，所以增幅和锻造根本发不出去。
  const grants = new Map<string, DTO>();
  if (command.items.length) {
    await mapMailBatch(command.items, async (a) => {
      const { data } = await api.http.get(`/api/v1/items/${segment(a.id)}/grant-options`);
      grants.set(a.id, data);
      return data;
    });
  }
  const attachments = command.items.length ? command.items : [null];
  const prepared = await mapMailBatch(attachments, async (a, i) => {
    const reward: DTO = { title: command.title, body: command.body, gold: i === 0 ? command.gold : 0, recipients: targets };
    const grant: DTO = a ? grants.get(a.id) || {} : {};
    if (a) Object.assign(reward, { itemId: a.id, count: a.count, pvfChecksum: grant.pvfChecksum,
      options: mailGrantOptions(a, grant) });
    const job = await api.http.post("/api/v1/mail/preview", reward, `${p.id}-preview-${i}`);
    const { data } = await api.http.get(`/api/v1/tasks/${job.id}/confirmation`);
    const names = (data.recipients || []).map((v: DTO) => ({ id: v.characterId, name: v.name, accountId: v.accountId }));
    if (names.length !== recipients.length || new Set(names.map((v: DTO) => v.id)).size !== recipients.length ||
      names.some((v: DTO) => owners.get(v.id) !== v.accountId)) throw new Error("收件名单已变更，请重新选择");
    let expiry = a?.expiration;
    const actual = job.reward?.attachments?.[0];
    if (a && actual && Object.hasOwn(actual, "expiresAt")) {
      const timestamp = actual.expiresAt ? Date.parse(actual.expiresAt) / 1000 : 0;
      if (Number.isFinite(timestamp)) expiry = { known: true, absoluteExpireTime: timestamp, usablePeriodDays: 0 };
    } else if (i === 0 && grant.expiration) expiry = { known: true, absoluteExpireTime: grant.expiration.defaultExpireTime || 0, usablePeriodDays: grant.expiration.usablePeriodDays || 0 };
    const step: Step = { id: `${p.id}-${i}`, label: `邮件 ${i + 1} / ${attachments.length}${a ? ` · ${a.name}（ID ${a.id}）× ${a.count} · ${itemExpirationLabel(expiry)}` : ""}`,
      path: `/api/v1/tasks/${job.id}/run`, body: { revision: job.revision, confirm: true, retry: false }, kind: "task", result: job };
    return { step, names };
  });
  p.steps.push(...prepared.map(v => v.step));
  p.recipients = prepared[0].names;
  p.summary = `${command.title}；每人金币 ${command.gold.toLocaleString()}；${attachments.length} 封邮件${attachments.length > 1 ? "（每种附件一封，金币仅随第一封）" : ""}`;
}

export async function scheduleMail(api: ConsoleAPI, step: Step) {
  const taskPath = step.path.replace(/\/(run|schedule)$/, "");
  // Persist intent first. Reloads and lost replies always reuse this task ID.
  if (step.attempted) {
    const task = (await api.http.get(taskPath)).data;
    if (task.schedule === "active" || task.schedule === "completed" || (task.pending === 0 && (!step.body.retry || task.failed === 0))) {
      step.result = task;
      return;
    }
    step.body.revision = task.revision;
  }
  step.attempted = true;
  api.persistPending();
  try { step.result = await api.http.post(taskPath + "/schedule", step.body, step.id); }
  catch (e) {
    if (!(e instanceof ApiError && e.status === 409)) throw e;
    const task = (await api.http.get(taskPath)).data;
    if (task.schedule !== "active" && task.schedule !== "completed") throw e;
    step.result = task;
  }
}
