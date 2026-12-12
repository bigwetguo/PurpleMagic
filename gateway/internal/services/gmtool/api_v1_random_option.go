package gmtool

// 魔法封印（random option）GM 编辑面。
//
//	GET  /api/v1/characters/{characterId}/random-option?container=&slot=
//	POST /api/v1/characters/{characterId}/random-option
//
// 部署形态（线上是两进程）：
//   - 浏览器连 GMService（external-gm）：它有完整 PVF、**没有 DB**；
//   - GMService 把 /api/v1/* 转发给 PlayerGateway（game-gateway）：它有 DB，
//     PVF 只是 RemoteCatalog（ReadText 不可用）。
//
// 所以 PVF 解析（候选面 / 档位 / 取值）通过 catalog RPC 在 GMService 侧完成，
// 本文件的 handler 只做"读行 → 请求计划 → 写行"，与 itemcfgBuildCapability /
// itemcfgApplyOptions 的分叉口径完全一致。
//
// 设计取舍：
//   - **独立接口，不进 inventory-operations 的预览/计划令牌流水**：一次封印调整的
//     结果本来就是随机的，"预览"没有意义；真正需要的是"当前三条是什么、能选什么"。
//   - 写入仍是单事务 + 单字段保存（`InventoryField(slots|warehouse)`）。
//   - 值一律按 0x77 行的有符号字节解释：`0xFE` 显示为 `-2`，避免面板里出现 254。

import (
	"crypto/rand"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"strconv"
	"strings"
	"time"

	dnfpvf "dnf90.local/gateway/internal/modules/dnf/pvf"
	dnfrepo "dnf90.local/gateway/internal/modules/dnf/repository"
)

const (
	randomOptionCountByteOffset  = 0x47
	randomOptionTypeByteOffset   = 0x48
	randomOptionValue1ByteOffset = 0x4B
	randomOptionValue2ByteOffset = 0x4E
	randomOptionStateByteOffset  = 0x51
	randomOptionChangeByteOffset = 0x52
	randomOptionLastByteOffset   = 0x56
)

var (
	errRandomOptionRevision    = errors.New("random option revision conflict")
	errRandomOptionRawTooShort = errors.New("该物品实例行格式尚未适配，暂不支持调整")
)

// randomOptionStored 是 0x77 行里的一条封印属性（也是 catalog RPC 的返回单元）。
type randomOptionStored struct {
	Type   byte `json:"type"`
	Value1 byte `json:"value1"`
	Value2 byte `json:"value2"`
}

func randomOptionStoredFromRaw(raw []byte) ([]randomOptionStored, bool) {
	if len(raw) != itemcfgItemListEntrySize {
		return nil, false
	}
	count := int(raw[randomOptionCountByteOffset])
	if count > randomOptionMaximumCount {
		return nil, false
	}
	options := make([]randomOptionStored, 0, count)
	seen := make(map[byte]struct{}, count)
	for index := 0; index < count; index++ {
		option := randomOptionStored{
			Type:   raw[randomOptionTypeByteOffset+index],
			Value1: raw[randomOptionValue1ByteOffset+index],
			Value2: raw[randomOptionValue2ByteOffset+index],
		}
		if option.Type == 0 {
			return nil, false
		}
		if _, duplicate := seen[option.Type]; duplicate {
			return nil, false
		}
		seen[option.Type] = struct{}{}
		options = append(options, option)
	}
	return options, true
}

// setRandomOptionStored 写回 0x77 行（**copy-on-write**，与游戏自己的写入器同款）。
// extra 镜像必须同步：装备模块移动装备时 RawEntry 为空会回落到 extra 里的旧行，
// 不同步会让客户端读回调整前的行（表现为变封装 / 无法穿戴）。
func setRandomOptionStored(stack *dnfrepo.ItemStack, options []randomOptionStored) {
	if stack == nil || len(options) > randomOptionMaximumCount {
		return
	}
	raw := append([]byte(nil), stack.RawEntry...)
	for index := randomOptionCountByteOffset; index <= randomOptionLastByteOffset; index++ {
		raw[index] = 0
	}
	raw[randomOptionCountByteOffset] = byte(len(options))
	for index, option := range options {
		raw[randomOptionTypeByteOffset+index] = option.Type
		raw[randomOptionValue1ByteOffset+index] = option.Value1
		raw[randomOptionValue2ByteOffset+index] = option.Value2
	}
	raw[randomOptionStateByteOffset] = 0
	raw[randomOptionChangeByteOffset] = 255
	stack.RawEntry = raw
	if stack.Extra == nil {
		stack.Extra = make(map[string]string, 16)
	}
	stack.Extra["random_option_count"] = strconv.Itoa(len(options))
	stack.Extra["random_option_state"] = "0"
	stack.Extra["random_option_changed_index"] = "255"
	encoded := fmt.Sprintf("%x", raw)
	for _, key := range []string{"equipment_raw_entry_hex", "current_raw_entry_77", "raw_entry_77"} {
		if _, present := stack.Extra[key]; present {
			stack.Extra[key] = encoded
		}
	}
	stack.Extra["raw_entry_hex"] = encoded
	for index := 0; index < randomOptionMaximumCount; index++ {
		prefix := fmt.Sprintf("random_option_%d_", index+1)
		if index < len(options) {
			stack.Extra[prefix+"type"] = strconv.Itoa(int(options[index].Type))
			stack.Extra[prefix+"value1"] = strconv.Itoa(int(options[index].Value1))
			stack.Extra[prefix+"value2"] = strconv.Itoa(int(options[index].Value2))
		} else {
			stack.Extra[prefix+"type"] = "0"
			stack.Extra[prefix+"value1"] = "0"
			stack.Extra[prefix+"value2"] = "0"
		}
	}
}

// randomOptionCurrentView 把行里的字节翻译成前端能直接显示的一条属性。
type randomOptionCurrentView struct {
	Index      int    `json:"index"`
	Type       int    `json:"type"`
	Name       string `json:"name"`
	Grade      int    `json:"grade"`
	GradeLabel string `json:"gradeLabel"`
	Value1     int    `json:"value1"`
	Value2     int    `json:"value2"`
	Percent    int    `json:"percent"`
}

// randomOptionCurrentViews 把行里的三条翻译成展示结构。
// names / gradeless 是 PVF 全量字典，用于「不在该装备属性组里」的强制写入词条；
// 传 nil 时退化为只认 plan。
func randomOptionCurrentViews(plan *randomOptionPlan, names map[int]string, gradeless map[int]bool, stored []randomOptionStored) []randomOptionCurrentView {
	out := make([]randomOptionCurrentView, 0, len(stored))
	for index, option := range stored {
		view := randomOptionCurrentView{
			Index:  index,
			Type:   int(option.Type),
			Value1: randomOptionDecodeValue(option.Value1),
			Value2: randomOptionDecodeValue(option.Value2),
		}
		if plan != nil {
			if names != nil && view.Name == "" {
				view.Name = names[int(option.Type)]
			}
			if choice, ok := randomOptionFindChoice(plan, int(option.Type)); ok {
				view.Name = choice.Name
				if !choice.Gradeless {
					// 优先用「百分比插值」判档：负数属性的两个端点可能倒挂
					// （例如「集中」是 -4 / -6），靠区间比较会永远落空。
					graded := 0
					if plan != nil && len(plan.Grades) > 0 && (choice.BaseLow != 0 || choice.BaseHigh != 0) {
						graded = randomOptionGradeOf(view.Value1, float64(choice.BaseLow), float64(choice.BaseHigh), plan.Grades)
					}
					if graded > 0 {
						view.Grade = graded
						view.GradeLabel = randomOptionGradeLabel(graded)
					} else {
						// 回退：区间是相邻闭区间（A.high == S.low），从高档往低档找。
						for index := len(choice.Grades) - 1; index >= 0; index-- {
							grade := choice.Grades[index]
							low, high := grade.Low, grade.High
							if low > high {
								low, high = high, low
							}
							if view.Value1 >= low && view.Value1 <= high {
								view.Grade = grade.Grade
								view.GradeLabel = grade.Label
								break
							}
						}
					}
				}
			}
		}
		if view.Name == "" && names != nil {
			view.Name = names[int(option.Type)]
		}
		if view.Name == "" {
			view.Name = fmt.Sprintf("属性 %d", option.Type)
		}
		if gradeless != nil && gradeless[int(option.Type)] {
			view.Grade, view.GradeLabel = 0, ""
		}
		if view.Value2 != 0 {
			view.Percent = int(float64(view.Value1) / float64(view.Value2) * 100)
		}
		out = append(out, view)
	}
	return out
}

func randomOptionFindChoice(plan *randomOptionPlan, optionType int) (randomOptionChoice, bool) {
	if plan == nil {
		return randomOptionChoice{}, false
	}
	for _, group := range plan.Groups {
		for _, choice := range group.Choices {
			if choice.Type == optionType {
				return choice, true
			}
		}
	}
	return randomOptionChoice{}, false
}

// randomOptionPick 按权重从一组候选里抽一条（同组内 type 不重复由调用方保证）。
//
// gradeLabel 非空时固定该档位（"S"/"A"/"B"/"C"）；takeMax 表示取该档位上限值。
// 属性本身仍按「该属性所有档位权重之和」抽，保持和游戏一致的属性分布。
func randomOptionPick(group randomOptionGroup, used map[int]bool, gradeLabel string, takeMax bool) (randomOptionStored, int, error) {
	weightOf := func(choice randomOptionChoice) int64 {
		weight := int64(0)
		for _, grade := range choice.Grades {
			if grade.Weight > 0 {
				weight += grade.Weight
			}
		}
		return weight
	}
	total := int64(0)
	candidates := make([]randomOptionChoice, 0, len(group.Choices))
	for _, choice := range group.Choices {
		if used[choice.Type] || len(choice.Grades) == 0 {
			continue
		}
		weight := weightOf(choice)
		if weight <= 0 {
			continue
		}
		candidates = append(candidates, choice)
		total += weight
	}
	if total <= 0 {
		return randomOptionStored{}, 0, errors.New("该属性组没有可用候选")
	}
	roll, err := randomOptionSecureInt(total)
	if err != nil {
		return randomOptionStored{}, 0, err
	}
	picked := candidates[len(candidates)-1]
	for _, choice := range candidates {
		weight := weightOf(choice)
		if roll < weight {
			picked = choice
			break
		}
		roll -= weight
	}

	var grade randomOptionGradeRange
	if label := strings.ToUpper(strings.TrimSpace(gradeLabel)); label != "" {
		found := false
		for _, candidate := range picked.Grades {
			if strings.EqualFold(candidate.Label, label) {
				grade, found = candidate, true
				break
			}
		}
		if !found {
			return randomOptionStored{}, 0, fmt.Errorf("属性「%s」没有档位 %s", picked.Name, label)
		}
	} else {
		weightTotal := int64(0)
		for _, candidate := range picked.Grades {
			if candidate.Weight > 0 {
				weightTotal += candidate.Weight
			}
		}
		if weightTotal <= 0 {
			return randomOptionStored{}, 0, errors.New("该属性没有可用档位")
		}
		gradeRoll, err := randomOptionSecureInt(weightTotal)
		if err != nil {
			return randomOptionStored{}, 0, err
		}
		grade = picked.Grades[len(picked.Grades)-1]
		for _, candidate := range picked.Grades {
			if candidate.Weight <= 0 {
				continue
			}
			if gradeRoll < candidate.Weight {
				grade = candidate
				break
			}
			gradeRoll -= candidate.Weight
		}
	}

	// grade.Low/High 保留 PVF 方向：负数属性的高档端更负（-6 比 -5 强）。
	// 取满值时用 grade.High（该档的强端），随机时在 min~max 之间取点。
	low, high := grade.Low, grade.High
	if low > high {
		low, high = high, low
	}
	value1 := low
	switch {
	case takeMax:
		value1 = grade.High
	case high > low:
		offset, err := randomOptionSecureInt(int64(high-low) + 1)
		if err != nil {
			return randomOptionStored{}, 0, err
		}
		value1 = low + int(offset)
	}
	return randomOptionStored{
		Type:   byte(picked.Type),
		Value1: randomOptionEncodeValue(float64(value1)),
		Value2: randomOptionEncodeValue(float64(picked.FullValue)),
	}, grade.Grade, nil
}

func randomOptionSecureInt(upper int64) (int64, error) {
	if upper <= 0 {
		return 0, errors.New("封印属性随机上界无效")
	}
	value, err := rand.Int(rand.Reader, big.NewInt(upper))
	if err != nil {
		return 0, fmt.Errorf("封印属性随机失败: %w", err)
	}
	return value.Int64(), nil
}

func randomOptionItemRevision(container string, slot int, stack dnfrepo.ItemStack) string {
	if stack.ItemID == 0 {
		return ""
	}
	return fmt.Sprintf("%s:%d:%d:%x", container, slot, stack.ItemID, stack.RawEntry)
}

// randomOptionView 是 GET 的 PVF 侧结果（catalog RPC 与本地共用同一形状）。
type randomOptionView struct {
	Plan         *randomOptionPlan         `json:"plan"`
	Options      []randomOptionCurrentView `json:"options"`
	RawSupported bool                      `json:"rawSupported"`
	RawReason    string                    `json:"rawReason,omitempty"`
	// AllChoices 只在 includeAll 时返回（GM 强制指定用的全表，几百项，默认不传）。
	AllChoices []randomOptionChoice `json:"allChoices,omitempty"`
	// Names / Gradeless 是 PVF 全量属性名与「无档位」集合。
	// 当前词条可能不在该装备的原生属性组里（GM 强制写入），靠它翻译名字与档位语义。
	Names     map[int]string `json:"names,omitempty"`
	Gradeless map[int]bool   `json:"gradeless,omitempty"`
}

// randomOptionPlanView 取 plan + 当前三条：线上走 catalog RPC（PVF 在 GMService），
// 单机部署直接本地解析。
func (s *Server) randomOptionPlanView(entry itemEntry, stack dnfrepo.ItemStack, includeAll bool) (randomOptionView, error) {
	if s.deps.Catalog != nil {
		var out randomOptionView
		err := s.deps.Catalog.background(catalogRequest{
			Operation:  "random-option-plan",
			ItemID:     entry.ID,
			Stack:      stack,
			IncludeAll: includeAll,
		}, &out)
		return out, err
	}
	return s.randomOptionViewLocal(entry, stack, includeAll)
}

func (s *Server) randomOptionViewLocal(entry itemEntry, stack dnfrepo.ItemStack, includeAll bool) (randomOptionView, error) {
	plan, source, err := s.randomOptionPlan(entry)
	if err != nil {
		return randomOptionView{}, err
	}
	config, cfgErr := s.randomOptionConfigFor(source)
	if cfgErr != nil {
		config = nil
	}
	out := randomOptionView{Plan: plan, Options: []randomOptionCurrentView{}}
	if len(stack.RawEntry) != itemcfgItemListEntrySize {
		out.RawReason = "该物品实例行格式尚未适配（长度不是 0x77）"
		return out, nil
	}
	stored, ok := randomOptionStoredFromRaw(stack.RawEntry)
	if !ok {
		out.RawReason = "该物品的封印属性字节无法解析"
		return out, nil
	}
	out.RawSupported = true
	if config != nil {
		out.Names = config.PostfixNames
		out.Gradeless = config.Gradeless
	}
	out.Options = randomOptionCurrentViews(plan, out.Names, out.Gradeless, stored)
	if includeAll && plan != nil && plan.Supported {
		out.AllChoices = s.randomOptionAllChoicesForEntry(source, config, entry, plan.Rarity, plan.MinimumLevel)
	}
	return out, nil
}

// randomOptionBuild 把"想选什么"算成三条字节：线上走 catalog RPC（要读 PVF 权重）。
func (s *Server) randomOptionBuild(entry itemEntry, mode string, entries []v1RandomOptionRequestEntry, openGrade string, openMax bool) ([]randomOptionStored, error) {
	if s.deps.Catalog != nil {
		var out []randomOptionStored
		err := s.deps.Catalog.background(catalogRequest{
			Operation:   "random-option-build",
			ItemID:      entry.ID,
			Mode:        mode,
			SealChoices: entries,
			OpenGrade:   openGrade,
			OpenMax:     openMax,
		}, &out)
		return out, err
	}
	plan, _, err := s.randomOptionPlan(entry)
	if err != nil {
		return nil, err
	}
	if !plan.Supported {
		return nil, fmt.Errorf("%w：%s", errRandomOptionUnsupported, plan.Reason)
	}
	return randomOptionBuildValues(plan, nil, mode, entries, openGrade, openMax)
}

// ---------------------------------------------------------------------------
// GET /api/v1/characters/{characterId}/random-option
// ---------------------------------------------------------------------------

func (s *Server) v1RandomOption(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	container := strings.TrimSpace(q.Get("container"))
	slot, slotErr := strconv.Atoi(strings.TrimSpace(q.Get("slot")))
	spec, ok := dnfrepo.ResourceContainer(container)
	if !ok || slotErr != nil || slot < spec.First || slot > spec.Last {
		v1Fail(w, r, 400, "invalid_slot", "物品位置无效", false)
		return
	}
	c, reader, ok := s.v1ResourceCharacter(w, r)
	if !ok || !s.v1RequireItemIndex(w, r) {
		return
	}
	rows, err := reader.InventoryPage(r.Context(), c, spec.ID, slot, 1, true)
	if err != nil {
		s.v1Unavailable(w, r, err)
		return
	}
	row, present, found := v1SelectedInventoryRow(rows, spec.ID, slot)
	if !found || !present {
		v1Fail(w, r, 404, "item_not_found", "该位置当前没有物品", false)
		return
	}
	entry, err := s.itemcfgEntry(row.Stack.ItemID)
	if err != nil {
		s.v1Unavailable(w, r, err)
		return
	}
	includeAll := q.Get("all") == "1" || strings.EqualFold(q.Get("all"), "true")
	view, err := s.randomOptionPlanView(entry, row.Stack, includeAll)
	if err != nil {
		s.logEvent("gm-random-option-error", "stage", "plan", "detail", err.Error())
		s.v1Unavailable(w, r, err)
		return
	}
	data := map[string]any{
		"characterId":    c.CharacterID,
		"container":      spec.ID,
		"containerName":  spec.Name,
		"slot":           slot,
		"itemTemplateId": entry.ID,
		"name":           entry.Name,
		"kind":           entry.Kind,
		"revision":       randomOptionItemRevision(spec.ID, slot, row.Stack),
		"pvfChecksum":    s.v1PVFChecksum(),
		"rawSupported":   view.RawSupported,
		"plan":           view.Plan,
		"options":        view.Options,
	}
	if view.RawReason != "" {
		data["rawReason"] = view.RawReason
	}
	if view.Options == nil {
		data["options"] = []randomOptionCurrentView{}
	}
	v1Reply(w, r, 200, v1Envelope{Data: data})
}

// ---------------------------------------------------------------------------
// POST /api/v1/characters/{characterId}/random-option
// ---------------------------------------------------------------------------

type v1RandomOptionRequest struct {
	Container string                       `json:"container"`
	Slot      *int                         `json:"slot"`
	Mode      string                       `json:"mode"`
	Options   []v1RandomOptionRequestEntry `json:"options"`
	Revision  string                       `json:"revision"`
	Reason    string                       `json:"reason"`
}

type v1RandomOptionRequestEntry struct {
	Type  int  `json:"type"`
	Grade int  `json:"grade"`
	Value *int `json:"value"`
}

func (s *Server) v1RandomOptionApply(w http.ResponseWriter, r *http.Request) {
	var body v1RandomOptionRequest
	if !v1Decode(w, r, &body) {
		return
	}
	if body.Slot == nil {
		v1Fail(w, r, 400, "invalid_slot", "缺少槽位", false)
		return
	}
	spec, ok := dnfrepo.ResourceContainer(strings.TrimSpace(body.Container))
	if !ok || *body.Slot < spec.First || *body.Slot > spec.Last {
		v1Fail(w, r, 400, "invalid_slot", "物品位置无效", false)
		return
	}
	if spec.ID == "equipped" || spec.Owner == "equipment" {
		v1Fail(w, r, 422, "equipped_unsupported", "身上穿戴的装备请先脱下再调整魔法封印", false)
		return
	}
	if spec.Owner != "character" {
		v1Fail(w, r, 422, "container_unsupported", "账号金库/共享仓库不支持魔法封印调整", false)
		return
	}
	mode := strings.TrimSpace(strings.ToLower(body.Mode))
	switch mode {
	case "open", "apply":
	default:
		v1Fail(w, r, 400, "invalid_mode", "mode 只接受 open 或 apply", false)
		return
	}
	if mode == "apply" && (len(body.Options) < 1 || len(body.Options) > randomOptionMaximumCount) {
		v1Fail(w, r, 422, "invalid_options", "apply 需要 1–3 条属性", false)
		return
	}
	c, reader, ok := s.v1ResourceCharacter(w, r)
	if !ok || !s.v1RequireItemIndex(w, r) {
		return
	}
	target, err := itemcfgResolveTarget(spec.List, *body.Slot)
	if err != nil {
		v1Fail(w, r, 422, "target_unsupported", err.Error(), false)
		return
	}
	if !s.randomOptionGuardOffline(w, r, c) {
		return
	}
	rows, err := reader.InventoryPage(r.Context(), c, spec.ID, *body.Slot, 1, true)
	if err != nil {
		s.v1Unavailable(w, r, err)
		return
	}
	row, present, found := v1SelectedInventoryRow(rows, spec.ID, *body.Slot)
	if !found || !present {
		v1Fail(w, r, 404, "item_not_found", "该位置当前没有物品", false)
		return
	}
	entry, err := s.itemcfgEntry(row.Stack.ItemID)
	if err != nil {
		s.v1Unavailable(w, r, err)
		return
	}
	stored, err := s.randomOptionBuild(entry, mode, body.Options, "", false)
	if err != nil {
		if errors.Is(err, errRandomOptionUnsupported) {
			v1Fail(w, r, 422, "not_supported", err.Error(), false)
			return
		}
		// 用户级拒绝（属性不在候选面 / 档位不存在 / 数值越界）走 422，其余走 503。
		if strings.Contains(err.Error(), "属性") || strings.Contains(err.Error(), "档位") || strings.Contains(err.Error(), "重复") {
			v1Fail(w, r, 422, "invalid_options", err.Error(), false)
			return
		}
		s.logEvent("gm-random-option-error", "stage", "build", "detail", err.Error())
		s.v1Unavailable(w, r, err)
		return
	}
	group, err := s.v1OperationGroup()
	if err != nil {
		s.v1Unavailable(w, r, err)
		return
	}
	if group.CharacterItems == nil {
		s.v1Unavailable(w, r, errors.New("角色物品事务未就绪"))
		return
	}

	requestedRevision := strings.TrimSpace(body.Revision)
	var newRevision string
	writeErr := group.CharacterItems.WithinCharacterItems(r.Context(), c.CharacterID, func(
		inventories dnfrepo.InventoryRepository, _ dnfrepo.EquipmentRepository,
	) error {
		record, exists, loadErr := inventories.Load(r.Context(), c.CharacterID)
		if loadErr != nil {
			return loadErr
		}
		if !exists {
			return errors.New("角色背包记录不存在")
		}
		record = dnfrepo.CloneInventory(record)
		entries := itemcfgEntriesOf(record, target)
		stack, found := entries[target.Key]
		if !found || stack.ItemID <= 0 || stack.Count <= 0 {
			return errors.New("该位置当前没有物品")
		}
		if stack.ItemID != int64(entry.ID) {
			return fmt.Errorf("%w：物品已变更", errRandomOptionRevision)
		}
		if len(stack.RawEntry) != itemcfgItemListEntrySize {
			return errRandomOptionRawTooShort
		}
		if requestedRevision != "" && requestedRevision != randomOptionItemRevision(spec.ID, *body.Slot, stack) {
			return fmt.Errorf("%w：物品行已变更，请刷新后重试", errRandomOptionRevision)
		}
		next := stack
		setRandomOptionStored(&next, stored)
		entries[target.Key] = next
		record.UpdatedAt = time.Now().UTC()
		if saveErr := dnfrepo.SaveInventoryFields(r.Context(), inventories, record, target.Field); saveErr != nil {
			return saveErr
		}
		newRevision = randomOptionItemRevision(spec.ID, *body.Slot, next)
		return nil
	})
	if writeErr != nil {
		switch {
		case errors.Is(writeErr, errRandomOptionRevision):
			v1Fail(w, r, 409, "revision_conflict", writeErr.Error(), false)
		case errors.Is(writeErr, errRandomOptionRawTooShort):
			v1Fail(w, r, 422, "raw_unsupported", writeErr.Error(), false)
		default:
			s.v1Unavailable(w, r, writeErr)
		}
		return
	}
	s.logEvent("gm-random-option",
		"character_id", c.CharacterID,
		"account_id", c.AccountID,
		"container", spec.ID,
		"slot", *body.Slot,
		"item_id", entry.ID,
		"name", entry.Name,
		"mode", mode,
		"entries", len(stored),
		"reason", strings.TrimSpace(body.Reason),
		"result", "applied")
	v1Reply(w, r, 200, v1Envelope{Data: map[string]any{
		"characterId":    c.CharacterID,
		"container":      spec.ID,
		"containerName":  spec.Name,
		"slot":           *body.Slot,
		"itemTemplateId": entry.ID,
		"name":           entry.Name,
		"mode":           mode,
		"options":        randomOptionCurrentViews(nil, nil, nil, stored),
		"revision":       newRevision,
		"notification":   "inventory_row_updated",
		"hint":           "已直接写入该角色背包行。角色重新登录（或重开背包）后客户端才会读到新行。",
	}})
}

// randomOptionBuildValues 把请求翻译成要写进 0x77 行的三条（必须能读 PVF 的一侧调用）。
func randomOptionBuildValues(plan *randomOptionPlan, allChoices []randomOptionChoice, mode string, entries []v1RandomOptionRequestEntry, openGrade string, openMax bool) ([]randomOptionStored, error) {
	if plan == nil {
		return nil, errRandomOptionUnsupported
	}
	if mode == "open" {
		if len(plan.Groups) != randomOptionMaximumCount {
			return nil, fmt.Errorf("%w：PVF 属性组不足 3 个", errRandomOptionUnsupported)
		}
		used := make(map[int]bool, randomOptionMaximumCount)
		out := make([]randomOptionStored, 0, randomOptionMaximumCount)
		for _, group := range plan.Groups {
			stored, _, err := randomOptionPick(group, used, openGrade, openMax)
			if err != nil {
				return nil, err
			}
			used[int(stored.Type)] = true
			out = append(out, stored)
		}
		return out, nil
	}
	used := make(map[int]bool, len(entries))
	out := make([]randomOptionStored, 0, len(entries))
	for _, requested := range entries {
		if requested.Type <= 0 || requested.Type > 255 {
			return nil, fmt.Errorf("属性编号 %d 无效", requested.Type)
		}
		if used[requested.Type] {
			return nil, errors.New("同一件装备不能重复选择同一个属性")
		}
		choice, ok := randomOptionFindChoice(plan, requested.Type)
		if !ok {
			// GM 强制指定：允许写该装备属性组之外的属性（防具专属的无等级属性等）。
			for _, candidate := range allChoices {
				if candidate.Type == requested.Type {
					choice, ok = candidate, true
					break
				}
			}
		}
		if !ok {
			return nil, fmt.Errorf("未知属性 %d（不在该装备属性组，也不在全表里）", requested.Type)
		}
		var grade randomOptionGradeRange
		if choice.Gradeless {
			// 无档位属性：忽略请求里的 grade 标签（前端/脚本可能仍按惯例传 "S"）。
			if len(choice.Grades) == 0 {
				return nil, fmt.Errorf("属性「%s」没有可用取值区间", choice.Name)
			}
			grade = choice.Grades[0]
		} else {
			selected, found := randomOptionSelectGrade(choice, requested.Grade)
			if !found {
				return nil, fmt.Errorf("属性「%s」没有档位 %d", choice.Name, requested.Grade)
			}
			grade = selected
		}
		// 数值口径：
		//   - 无档位属性（gradeless）：直接用请求值，clamp 到 PVF 区间；
		//   - 有档位属性：只有落在该档位区间内的显式值才采用，否则按区间随机。
		//     前端对分级属性会固定传 value=0（表示"用档位"），不能因此报越界。
		// 负数属性的档位区间可能倒挂（-5 ~ -6），统一排序后再取点。
		gradeLow, gradeHigh := grade.Low, grade.High
		if gradeLow > gradeHigh {
			gradeLow, gradeHigh = gradeHigh, gradeLow
		}
		value1 := gradeLow
		useExplicit := requested.Value != nil
		if useExplicit {
			if choice.Gradeless {
				value1 = *requested.Value
				if value1 < gradeLow {
					value1 = gradeLow
				}
				if value1 > gradeHigh {
					value1 = gradeHigh
				}
			} else if *requested.Value >= gradeLow && *requested.Value <= gradeHigh {
				value1 = *requested.Value
			} else {
				useExplicit = false
			}
		}
		if !useExplicit && gradeHigh > gradeLow {
			offset, err := randomOptionSecureInt(int64(gradeHigh-gradeLow) + 1)
			if err != nil {
				return nil, err
			}
			value1 = gradeLow + int(offset)
		}
		used[requested.Type] = true
		out = append(out, randomOptionStored{
			Type:   byte(choice.Type),
			Value1: randomOptionEncodeValue(float64(value1)),
			Value2: randomOptionEncodeValue(float64(choice.FullValue)),
		})
	}
	return out, nil
}

// randomOptionSelectGrade 解析前端选的档位：0 = 随机（按 PVF 权重抽一档）。
func randomOptionSelectGrade(choice randomOptionChoice, grade int) (randomOptionGradeRange, bool) {
	if grade == 0 {
		if len(choice.Grades) == 0 {
			return randomOptionGradeRange{}, false
		}
		if len(choice.Grades) == 1 {
			return choice.Grades[0], true
		}
		total := int64(0)
		for _, candidate := range choice.Grades {
			if candidate.Weight > 0 {
				total += candidate.Weight
			}
		}
		if total <= 0 {
			return choice.Grades[len(choice.Grades)-1], true
		}
		roll, err := randomOptionSecureInt(total)
		if err != nil {
			return randomOptionGradeRange{}, false
		}
		for _, candidate := range choice.Grades {
			if candidate.Weight <= 0 {
				continue
			}
			if roll < candidate.Weight {
				return candidate, true
			}
			roll -= candidate.Weight
		}
		return choice.Grades[len(choice.Grades)-1], true
	}
	for _, candidate := range choice.Grades {
		if candidate.Grade == grade {
			return candidate, true
		}
	}
	return randomOptionGradeRange{}, false
}

// randomOptionPlan 读运行时 PVF 并解析这件装备的候选面（只在有 PVF 的一侧调用）。
func (s *Server) randomOptionPlan(entry itemEntry) (*randomOptionPlan, dnfpvf.Source, error) {
	source, err := s.source()
	if err != nil {
		return nil, nil, err
	}
	if source == nil {
		return nil, nil, errors.New("运行时 PVF 不可用")
	}
	config, err := s.randomOptionConfigFor(source)
	if err != nil {
		return nil, nil, err
	}
	plan, err := s.randomOptionPlanForEntry(source, config, entry)
	if err != nil {
		return nil, nil, err
	}
	return plan, source, nil
}

// randomOptionGuardOffline 在线角色改背包行会被客户端缓存覆盖：明确拒绝。
func (s *Server) randomOptionGuardOffline(w http.ResponseWriter, r *http.Request, c dnfrepo.CharacterSummary) bool {
	panelID, err := strconv.Atoi(strings.TrimSpace(c.CharacterID))
	if err != nil {
		return true
	}
	probe, ok := probeCharacterID(panelID)
	if !ok {
		return true
	}
	status := s.characterOnline(probe)
	if !status.known {
		return true
	}
	if status.online {
		v1Fail(w, r, 409, "character_online",
			"角色正在线上，请先下线再调整魔法封印（在线修改会被客户端缓存覆盖）", false)
		return false
	}
	return true
}
