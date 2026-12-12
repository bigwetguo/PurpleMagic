package gmtool

// magic_seal_raw.go —— 魔法封印编辑的"真正生效"版本。
//
// 背景（2026-11-23）：
//   magic_seal.go 的第一版把词条写进 dnf_inventory_item_extra 的
//   random_option_* 键就结束了。但游戏服读的是 dnf_inventory_items.raw_entry
//   这一行 0x77 字节里的 0x47..0x56 区（inventory/owner_random_option.go 的
//   randomOptionsFromRaw 只认 RawEntry），extra 只是它自己写回的镜像。
//   于是 GM 面板显示"已保存"，进游戏却没有变化 —— 这就是验证没过的原因。
//
// 本文件把写入改成"raw + extra 双写"：
//   - 词条字节由 catalog RPC（GMService，能读完整 PVF）按当前 PVF 的
//     [postfix grade modification] / [choose postfix] 计算，不再用写死的档位表；
//   - raw_entry 用与游戏服 setRandomOptions 同一套字节布局；
//   - extra 同步 random_option_* / raw_entry_hex 等镜像，供装备移动时回退使用。
//
// 路由复用原来的三条（api_v1.go），前端 MagicSeal.tsx 不需要改协议，
// 只是 entries 的 grade 现在来自真实 PVF 档位，并新增 mode="open"（一键三条）。

import (
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	dnfrepo "dnf90.local/gateway/internal/modules/dnf/repository"
)

// msSealItem 是一行装备的原始数据。
type msSealItem struct {
	ItemID int64
	Raw    []byte
	Extra  map[string]string
}

// msSealLocator 把容器 + 槽位翻译成「表 + 主键条件」。
//
// 两种落点：
//   - 背包类（equipment/consumables/...）→ dnf_inventory_items，键是 `list:slot`
//   - 穿戴中（equipped）→ dnf_equipment_entries，键是 slot_index
//
// 穿戴中的装备必须支持：玩家把封印装备穿在身上时也要能改，写回的是
// Equipment 这份权威存储，和 adminops 的 equipped 分支同一口径。
type msSealLocator struct {
	itemsQuery string
	extraQuery string
	updateSQL  string
	args       []any // 不含 raw
	extraArgs  []any
}

func msSealLocatorFor(container string, characterID string, slot int) (msSealLocator, error) {
	if container == "equipped" {
		return msSealLocator{
			itemsQuery: `SELECT item_id, raw_entry FROM dnf_equipment_entries WHERE character_id=? AND slot_index=?`,
			extraQuery: `SELECT extra_key, extra_value FROM dnf_equipment_entry_extra WHERE character_id=? AND entry_key=?`,
			updateSQL:  `UPDATE dnf_equipment_entries SET raw_entry=? WHERE character_id=? AND slot_index=?`,
			args:       []any{characterID, slot},
			extraArgs:  []any{characterID, fmt.Sprintf("%d", slot)},
		}, nil
	}
	collection, list, ok := msContainers(container)
	if !ok {
		return msSealLocator{}, fmt.Errorf("不支持的容器 %q（仅支持背包装备、仓库与穿戴中）", container)
	}
	entry := fmt.Sprintf("%d:%d", list, slot)
	return msSealLocator{
		itemsQuery: `SELECT item_id, raw_entry FROM dnf_inventory_items WHERE character_id=? AND collection_name=? AND entry_key=?`,
		extraQuery: `SELECT extra_key, extra_value FROM dnf_inventory_item_extra WHERE character_id=? AND collection_name=? AND entry_key=?`,
		updateSQL:  `UPDATE dnf_inventory_items SET raw_entry=? WHERE character_id=? AND collection_name=? AND entry_key=?`,
		args:       []any{characterID, collection, entry},
		extraArgs:  []any{characterID, collection, entry},
	}, nil
}

// msLoadSealItem 读 item_id、raw_entry 与全部 extra。
func (s *Server) msLoadSealItem(characterID, container string, slot int) (msSealItem, error) {
	locator, err := msSealLocatorFor(container, characterID, slot)
	if err != nil {
		return msSealItem{}, err
	}
	var item msSealItem
	err = s.db.QueryRow(locator.itemsQuery, locator.args...).Scan(&item.ItemID, &item.Raw)
	if errors.Is(err, sql.ErrNoRows) {
		return msSealItem{}, nil
	}
	if err != nil {
		return msSealItem{}, err
	}

	rows, err := s.db.Query(locator.extraQuery, locator.extraArgs...)
	if err != nil {
		return msSealItem{}, err
	}
	defer rows.Close()
	item.Extra = map[string]string{}
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			return msSealItem{}, err
		}
		item.Extra[k] = v
	}
	return item, rows.Err()
}

// msSaveSealRow 在**同一事务**里写 raw_entry 与 extra 镜像。
func (s *Server) msSaveSealRow(characterID, container string, slot int, raw []byte, updates map[string]string) error {
	locator, err := msSealLocatorFor(container, characterID, slot)
	if err != nil {
		return err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	args := append([]any{raw}, locator.args...)
	if _, err = tx.Exec(locator.updateSQL, args...); err != nil {
		return err
	}
	// 注意：MySQL 默认 affected-rows 只统计"值真的变了"的行，写回同样的字节
	// 会返回 0。不能拿 0 当"行不存在"。
	for k, v := range updates {
		if container == "equipped" {
			if _, err := tx.Exec(
				`INSERT INTO dnf_equipment_entry_extra (character_id, entry_key, extra_key, extra_value)
				 VALUES (?, ?, ?, ?)
				 ON DUPLICATE KEY UPDATE extra_value=VALUES(extra_value)`,
				locator.extraArgs[0], locator.extraArgs[1], k, v); err != nil {
				return fmt.Errorf("%s: %w", k, err)
			}
			continue
		}
		if _, err := tx.Exec(
			`INSERT INTO dnf_inventory_item_extra (character_id, collection_name, entry_key, extra_key, extra_value)
			 VALUES (?, ?, ?, ?, ?)
			 ON DUPLICATE KEY UPDATE extra_value=VALUES(extra_value)`,
			locator.extraArgs[0], locator.extraArgs[1], locator.extraArgs[2], k, v); err != nil {
			return fmt.Errorf("%s: %w", k, err)
		}
	}
	return tx.Commit()
}

// msSealGradeRanges 把 plan 的档位表转成前端用的 {S:[75,100],A:[50,75],...}。
func msSealGradeRanges(plan *randomOptionPlan) map[string][2]int {
	out := map[string][2]int{}
	if plan == nil {
		return out
	}
	for _, grade := range plan.Grades {
		if grade.Label == "" {
			continue
		}
		out[grade.Label] = [2]int{grade.Low, grade.High}
	}
	return out
}

// msSealChoices 把 plan 的三组候选压平成前端下拉项。
func msSealChoices(plan *randomOptionPlan) []map[string]any {
	out := []map[string]any{}
	if plan == nil {
		return out
	}
	seen := map[int]bool{}
	for _, group := range plan.Groups {
		for _, choice := range group.Choices {
			if seen[choice.Type] {
				continue
			}
			seen[choice.Type] = true
			grades := []map[string]any{}
			for _, grade := range choice.Grades {
				grades = append(grades, map[string]any{
					"grade":  grade.Grade,
					"label":  grade.Label,
					"low":    grade.Low,
					"high":   grade.High,
					"weight": grade.Weight,
				})
			}
			out = append(out, map[string]any{
				"type":      choice.Type,
				"name":      choice.Name,
				"fullValue": choice.FullValue,
				"gradeless": choice.Gradeless,
				"grades":    grades,
			})
		}
	}
	return out
}

// msSealEntries 把 raw 里的三条翻译成前端契约（index 从 1 开始）。
func msSealEntries(plan *randomOptionPlan, names map[int]string, gradeless map[int]bool, stored []randomOptionStored) []map[string]any {
	entries := []map[string]any{}
	views := randomOptionCurrentViews(plan, names, gradeless, stored)
	for index, view := range views {
		gradable := true
		if plan != nil {
			if choice, ok := randomOptionFindChoice(plan, view.Type); ok {
				gradable = !choice.Gradeless
			}
		}
		if gradeless != nil {
			if valueless, ok := gradeless[view.Type]; ok {
				gradable = !valueless
			}
		}
		entries = append(entries, map[string]any{
			"index":    index + 1,
			"type":     view.Type,
			"name":     view.Name,
			"value1":   view.Value1,
			"value2":   view.Value2,
			"percent":  view.Percent,
			"grade":    view.GradeLabel,
			"gradable": gradable,
		})
	}
	return entries
}

// msSealLegacyEntries 是 raw 不可用时的兜底：从旧版写下的 extra 键读。
func msSealLegacyEntries(extra map[string]string) ([]map[string]any, int) {
	entries := []map[string]any{}
	for n := 1; n <= magicSealMaxCount; n++ {
		t := msExtraInt(extra, fmt.Sprintf("random_option_%d_type", n))
		v1 := msExtraInt(extra, fmt.Sprintf("random_option_%d_value1", n))
		v2 := msExtraInt(extra, fmt.Sprintf("random_option_%d_value2", n))
		if t == 0 && v1 == 0 && v2 == 0 {
			continue
		}
		entry := map[string]any{
			"index": n, "type": t, "name": msOptionNames[t],
			"value1": v1, "value2": v2, "gradable": msOptionGraded[t],
		}
		if v2 > 0 {
			entry["percent"] = v1 * 100 / v2
		}
		entries = append(entries, entry)
	}
	count := msExtraInt(extra, "random_option_count")
	if count <= 0 {
		count = len(entries)
	}
	return entries, count
}

func msExtraInt(extra map[string]string, key string) int {
	value, err := strconv.Atoi(strings.TrimSpace(extra[key]))
	if err != nil {
		return 0
	}
	return value
}

// ---------------------------------------------------------------------------
// GET /api/v1/characters/{characterId}/magic-seal/{container}/{slot}
// ---------------------------------------------------------------------------

func (s *Server) v1MagicSealStateV2(w http.ResponseWriter, r *http.Request) {
	characterID := r.PathValue("characterId")
	container := r.PathValue("container")
	slot, err := strconv.Atoi(r.PathValue("slot"))
	if err != nil || slot < 0 {
		v1Fail(w, r, 400, "invalid_slot", "槽位参数无效", false)
		return
	}
	if s.db == nil {
		v1Fail(w, r, 503, "db_unavailable", "数据库不可用", true)
		return
	}
	item, err := s.msLoadSealItem(characterID, container, slot)
	if err != nil {
		v1Fail(w, r, 503, "read_failed", "读取失败: "+err.Error(), true)
		return
	}
	if item.ItemID == 0 {
		v1Fail(w, r, 404, "item_not_found", "该槽位没有物品", false)
		return
	}
	entry, err := s.itemcfgEntry(item.ItemID)
	if err != nil {
		v1Fail(w, r, 503, "item_index_unavailable", "装备信息读取失败: "+err.Error(), true)
		return
	}
	stack := dnfrepo.ItemStack{ItemID: item.ItemID, Count: 1, RawEntry: item.Raw, Extra: item.Extra}
	includeAll := r.URL.Query().Get("all") == "1" || strings.EqualFold(r.URL.Query().Get("all"), "true")
	view, err := s.randomOptionPlanView(entry, stack, includeAll)
	if err != nil {
		s.logEvent("gm-magic-seal-error", "stage", "plan", "detail", err.Error())
		v1Fail(w, r, 503, "plan_unavailable", "读取封印候选失败: "+err.Error(), true)
		return
	}

	count := 0
	entries := []map[string]any{}
	source := "none"
	if view.RawSupported {
		if stored, ok := randomOptionStoredFromRaw(item.Raw); ok {
			count = len(stored)
			entries = msSealEntries(view.Plan, view.Names, view.Gradeless, stored)
			source = "raw"
		}
	}
	// raw 不可用（老数据 / 非 0x77 行）时回退 extra，并明确告诉前端"未落 raw"。
	if source == "none" {
		if legacy, legacyCount := msSealLegacyEntries(item.Extra); len(legacy) > 0 {
			count, entries, source = legacyCount, legacy, "extra"
		}
	}

	data := map[string]any{
		"itemId":          item.ItemID,
		"name":            entry.Name,
		"hasRandomOption": source != "none",
		"count":           count,
		"entries":         entries,
		"source":          source,
		"rawSupported":    view.RawSupported,
		"grades":          msSealGradeRanges(view.Plan),
		"choices":         msSealChoices(view.Plan),
		"allChoices":      msSealChoices2(view.AllChoices),
		"supported":       view.Plan != nil && view.Plan.Supported,
		"maxCount":        magicSealMaxCount,
	}
	if view.Plan != nil {
		data["rarity"] = view.Plan.Rarity
		data["rarityName"] = view.Plan.RarityLabel
		data["level"] = view.Plan.MinimumLevel
		data["pvfPath"] = view.Plan.PVFPath
	}
	if view.RawReason != "" {
		data["rawReason"] = view.RawReason
	}
	if !view.RawSupported {
		data["warning"] = "该装备还没有实例行（raw_entry 为空）。请让角色登录进一次游戏后再回来调整，否则保存会失败。"
	}
	v1Reply(w, r, 200, v1Envelope{Data: data})
}

// ---------------------------------------------------------------------------
// POST /api/v1/characters/{characterId}/magic-seal-operations
// ---------------------------------------------------------------------------

type msSealOperationBody struct {
	Container string `json:"container"`
	Slot      int    `json:"slot"`
	Count     int    `json:"count"`
	Mode      string  `json:"mode"`
	Grade     string  `json:"grade"`
	Max       bool    `json:"max"`
	Options   []struct {
		Type  int    `json:"type"`
		Grade string `json:"grade"`
		Value int    `json:"value"`
	} `json:"options"`
	Reason string `json:"reason"`
}

func (s *Server) v1MagicSealOperationV2(w http.ResponseWriter, r *http.Request) {
	characterID := r.PathValue("characterId")
	var body msSealOperationBody
	if !v1DecodeLimit(w, r, &body, 64<<10) {
		return
	}
	mode := strings.ToLower(strings.TrimSpace(body.Mode))
	switch mode {
	case "", "apply":
		mode = "apply"
	case "open":
	default:
		v1Fail(w, r, 400, "invalid_mode", "mode 只接受 open 或 apply", false)
		return
	}
	if mode == "open" {
		body.Count = magicSealMaxCount
	} else if body.Count < 1 || body.Count > magicSealMaxCount || len(body.Options) < body.Count {
		v1Fail(w, r, 422, "invalid_options", "词条数量或参数无效（1–3 条）", false)
		return
	}

	if s.db == nil {
		v1Fail(w, r, 503, "db_unavailable", "数据库不可用", true)
		return
	}
	if panelID, err := strconv.Atoi(characterID); err == nil {
		if probe, ok := probeCharacterID(panelID); ok {
			if status := s.characterOnline(probe); status.known && status.online {
				v1Fail(w, r, 409, "character_online",
					"角色正在线上，请先下线再调整魔法封印（在线修改会被客户端缓存覆盖）", false)
				return
			}
		}
	}

	item, err := s.msLoadSealItem(characterID, body.Container, body.Slot)
	if err != nil {
		v1Fail(w, r, 503, "read_failed", "读取失败: "+err.Error(), true)
		return
	}
	if item.ItemID == 0 {
		v1Fail(w, r, 404, "item_not_found", "该槽位没有物品", false)
		return
	}
	if len(item.Raw) != itemcfgItemListEntrySize {
		v1Fail(w, r, 422, "raw_unsupported",
			fmt.Sprintf("该装备还没有实例行（raw_entry 长度 %d，应为 %d）。请让角色登录进一次游戏后再调整。", len(item.Raw), itemcfgItemListEntrySize), false)
		return
	}
	entry, err := s.itemcfgEntry(item.ItemID)
	if err != nil {
		v1Fail(w, r, 503, "item_index_unavailable", "装备信息读取失败: "+err.Error(), true)
		return
	}

	choices := make([]v1RandomOptionRequestEntry, 0, magicSealMaxCount)
	if mode == "apply" {
		for index := 0; index < body.Count; index++ {
			option := body.Options[index]
			if option.Type <= 0 {
				v1Fail(w, r, 422, "invalid_options", fmt.Sprintf("第 %d 条没有选择属性", index+1), false)
				return
			}
			entryValue := option.Value
			choices = append(choices, v1RandomOptionRequestEntry{
				Type:  option.Type,
				Grade: msSealGradeNumber(option.Grade),
				Value: &entryValue,
			})
		}
	} else {
		// 一键三条：choices 留空，让 catalog 按组权重抽满 3 条（属性与档位都随机）。
		choices = nil
	}

	stored, err := s.randomOptionBuild(entry, mode, choices, body.Grade, body.Max)
	if err != nil {
		if errors.Is(err, errRandomOptionUnsupported) {
			v1Fail(w, r, 422, "not_supported", err.Error(), false)
			return
		}
		if strings.Contains(err.Error(), "属性") || strings.Contains(err.Error(), "档位") ||
			strings.Contains(err.Error(), "重复") || strings.Contains(err.Error(), "数值") {
			v1Fail(w, r, 422, "invalid_options", err.Error(), false)
			return
		}
		s.logEvent("gm-magic-seal-error", "stage", "build", "detail", err.Error())
		v1Fail(w, r, 503, "build_failed", "计算封印属性失败: "+err.Error(), true)
		return
	}

	stack := dnfrepo.ItemStack{ItemID: item.ItemID, Count: 1, RawEntry: append([]byte(nil), item.Raw...), Extra: item.Extra}
	setRandomOptionStored(&stack, stored)
	if err := s.msSaveSealRow(characterID, body.Container, body.Slot, stack.RawEntry, stack.Extra); err != nil {
		s.logEvent("gm-magic-seal-error", "stage", "save", "detail", err.Error())
		v1Fail(w, r, 503, "save_failed", "写入失败: "+err.Error(), true)
		return
	}

	s.logEvent("gm-magic-seal",
		"character_id", characterID,
		"container", body.Container,
		"slot", body.Slot,
		"item_id", item.ItemID,
		"name", entry.Name,
		"mode", mode,
		"entries", len(stored),
		"reason", strings.TrimSpace(body.Reason),
		"result", "applied")

	view, viewErr := s.randomOptionPlanView(entry, stack, false)
	entries := msSealEntries(nil, nil, nil, stored)
	count := len(stored)
	if viewErr == nil && view.Plan != nil {
		entries = msSealEntries(view.Plan, view.Names, view.Gradeless, stored)
	}
	v1Reply(w, r, 200, v1Envelope{Data: map[string]any{
		"ok":             true,
		"characterId":    characterID,
		"container":      body.Container,
		"slot":           body.Slot,
		"itemId":         item.ItemID,
		"name":           entry.Name,
		"mode":           mode,
		"count":          count,
		"entries":        entries,
		"rawBytes":       len(stack.RawEntry),
		"notification":   "inventory_row_updated",
		"hint":           "已写入 raw_entry（0x77 行的 0x47–0x56）并同步 extra 镜像。角色重新登录后游戏内生效。",
	}})
}

// msSealGradeNumber 把前端的 "S/A/B/C" 转成 PVF 的档位序号（1=C … 4=S）。
// 空字符串返回 0 = 随机档位。
func msSealGradeNumber(grade string) int {
	switch strings.ToUpper(strings.TrimSpace(grade)) {
	case "C":
		return 1
	case "B":
		return 2
	case "A":
		return 3
	case "S":
		return 4
	default:
		return 0
	}
}

// msSealChoices2 与 msSealChoices 同形，但输入是扁平的候选切片（全表模式）。
func msSealChoices2(choices []randomOptionChoice) []map[string]any {
	out := []map[string]any{}
	for _, choice := range choices {
		grades := []map[string]any{}
		for _, grade := range choice.Grades {
			grades = append(grades, map[string]any{
				"grade":  grade.Grade,
				"label":  grade.Label,
				"low":    grade.Low,
				"high":   grade.High,
				"weight": grade.Weight,
			})
		}
		out = append(out, map[string]any{
			"type":      choice.Type,
			"name":      choice.Name,
			"fullValue": choice.FullValue,
			"gradeless": choice.Gradeless,
			"grades":    grades,
		})
	}
	return out
}
