package gmtool

// 把 randomOptionConfig 落到"某一件装备能洗出哪些属性、每档的值区间是多少"。
// 输入是 GM 物品索引里的 itemEntry（含 PVF 路径），输出直接给前端渲染。

import (
	"errors"
	"fmt"
	"sort"
	"strings"

	dnfpvf "dnf90.local/gateway/internal/modules/dnf/pvf"
)

// randomOptionPlanForEntry 返回一件装备的封印编辑面（带缓存）。
func (s *Server) randomOptionPlanForEntry(source dnfpvf.Source, config *randomOptionConfig, entry itemEntry) (*randomOptionPlan, error) {
	if s == nil || s.randomOption == nil {
		return nil, errors.New("random option store is unavailable")
	}
	s.randomOption.mu.Lock()
	defer s.randomOption.mu.Unlock()
	if s.randomOption.checksum != config.Checksum {
		s.randomOption.resetLocked(config.Checksum)
	}
	if plan, ok := s.randomOption.plans[entry.ID]; ok {
		return plan, nil
	}
	if err, ok := s.randomOption.planErrors[entry.ID]; ok {
		return nil, err
	}
	plan, err := buildRandomOptionPlan(source, config, entry)
	if err != nil {
		s.randomOption.planErrors[entry.ID] = err
		return nil, err
	}
	s.randomOption.plans[entry.ID] = plan
	return plan, nil
}

func buildRandomOptionPlan(source dnfpvf.Source, config *randomOptionConfig, entry itemEntry) (*randomOptionPlan, error) {
	plan := &randomOptionPlan{
		ItemID:   entry.ID,
		Name:     entry.Name,
		PVFPath:  entry.PVFPath,
		MaxCount: randomOptionMaximumCount,
	}
	unsupported := func(reason string) (*randomOptionPlan, error) {
		plan.Supported = false
		plan.Reason = reason
		return plan, nil
	}
	if entry.Kind != "equipment" || entry.PVFPath == "" {
		return unsupported("该物品不是装备")
	}
	// 注意（2026-11-23）：**不读装备的 .equ 文件**。
	// 线上这份 Script.pvf 是裁剪版：equipment.lst 里引用的
	// `character/**/xxxx.equ` 大部分没有实体，ReadText 会直接 "pvf file not found"。
	// 所以 rarity / 等级 / 装备类型全部改用物品索引里的字段（items.json 与游戏服
	// 同一份 PVF 生成），只用 PVF 读 etc/randomoption/* 这几张表。
	minimumLevel := int64(entry.MinLevel)
	rarity := int64(entry.Rarity)
	equipmentType := entry.Tag
	if rarity != 2 && rarity != 3 {
		return unsupported("该装备不是稀有/神器品级，没有魔法封印")
	}
	if strings.TrimSpace(equipmentType) == "" {
		return unsupported("物品索引缺少装备类型，无法确定封印属性组")
	}
	plan.MinimumLevel = minimumLevel
	plan.Rarity = rarity
	plan.RarityLabel = randomOptionRarityLabel(rarity)
	plan.Grades = append(plan.Grades, config.GradeWeights[rarity]...)

	keys := randomOptionEquipmentKeys(entry.PVFPath, equipmentType)
	initialGroups, _, initialFound := randomOptionSelectedGroups(config.InitialSelect[rarity], keys)
	if !initialFound {
		return unsupported("PVF 里没有这件装备的封印属性组（" + entry.PVFPath + "）")
	}
	modifiedGroups, _, modifiedFound := randomOptionSelectedGroups(config.ModifiedSelect[rarity], keys)
	if !modifiedFound {
		modifiedGroups = initialGroups
	}

	if len(config.ChooseBounds) == 0 {
		return unsupported("PVF 缺少 [choose postfix] 档位区间")
	}

	// 同一属性 id 在多个组里出现时只读一次 PVF。
	type valueRangeEntry struct {
		optionType int
		low, high  float64
	}
	valueCache := make(map[int64]valueRangeEntry, 24)
	valueRange := func(optionID int64) (int, float64, float64, error) {
		if cached, ok := valueCache[optionID]; ok {
			return cached.optionType, cached.low, cached.high, nil
		}
		optionPath := config.OptionPaths[optionID]
		if optionPath == "" {
			return 0, 0, 0, fmt.Errorf("属性 %d 在 randomoption.lst 里没有路径", optionID)
		}
		optionType, low, high, err := randomOptionValueRange(source, optionPath, minimumLevel)
		if err != nil {
			return 0, 0, 0, err
		}
		valueCache[optionID] = valueRangeEntry{optionType: optionType, low: low, high: high}
		return optionType, low, high, nil
	}

	for index := 0; index < randomOptionMaximumCount; index++ {
		groupID := initialGroups[index]
		weighted := config.Groups[groupID]
		if len(weighted) == 0 {
			return unsupported(fmt.Sprintf("属性组 %d 在 optiongrouping.etc 里没有定义", groupID))
		}
		// 并集：initial 组 + modified 组（同 index），保证玩家已洗出的属性选得回来。
		entries := make([]randomOptionWeightedID, 0, len(weighted)*2)
		entries = append(entries, weighted...)
		modifiedGroupID := modifiedGroups[index]
		if modifiedGroupID != groupID {
			entries = append(entries, config.Groups[modifiedGroupID]...)
		}

		group := randomOptionGroup{Index: index}
		seenType := make(map[int]bool, len(entries))
		for _, item := range entries {
			optionType, lowValue, highValue, err := valueRange(item.OptionID)
			if err != nil {
				return nil, err
			}
			if optionType <= 0 || optionType > 255 || seenType[optionType] {
				continue
			}
			seenType[optionType] = true
			choice := randomOptionChoice{
				Type:      optionType,
				Name:      randomOptionChoiceName(config, optionType),
				FullValue: randomOptionDecodeValue(randomOptionEncodeValue(highValue)),
				Gradeless: config.Gradeless[optionType] || len(config.GradeWeights[rarity]) == 0,
				BaseLow:   randomOptionDecodeValue(randomOptionEncodeValue(lowValue)),
				BaseHigh:  randomOptionDecodeValue(randomOptionEncodeValue(highValue)),
			}
			if choice.Gradeless {
				// 无档位属性的 PVF 两端不一定按小大排列（例如 `42 10` / `82 -1`），
				// 直接按字面顺序写入会让面板显示倒挂区间，这里统一排序后再落库。
				flatLow := randomOptionDecodeValue(randomOptionEncodeValue(lowValue))
				flatHigh := randomOptionDecodeValue(randomOptionEncodeValue(highValue))
				if flatLow > flatHigh {
					flatLow, flatHigh = flatHigh, flatLow
				}
				choice.FullValue = flatHigh
				choice.Grades = []randomOptionGradeRange{{
					Grade:  0,
					Label:  "",
					Low:    flatLow,
					High:   flatHigh,
					Weight: item.Weight,
				}}
			} else {
				for _, grade := range config.GradeWeights[rarity] {
					low, high := randomOptionGradeRangeFor(lowValue, highValue, grade)
					choice.Grades = append(choice.Grades, randomOptionGradeRange{
						Grade:  grade.Grade,
						Label:  grade.Label,
						Low:    low,
						High:   high,
						Weight: item.Weight * grade.Weight,
					})
				}
			}
			group.Choices = append(group.Choices, choice)
		}
		if len(group.Choices) == 0 {
			return unsupported(fmt.Sprintf("属性组 %d 没有可用属性", groupID))
		}
		plan.Groups = append(plan.Groups, group)
	}
	plan.Supported = true
	return plan, nil
}

func randomOptionChoiceName(config *randomOptionConfig, optionType int) string {
	if config != nil {
		if name := config.PostfixNames[optionType]; name != "" {
			return name
		}
	}
	return fmt.Sprintf("属性 %d", optionType)
}

func randomOptionRarityLabel(rarity int64) string {
	switch rarity {
	case 2:
		return "稀有"
	case 3:
		return "神器"
	case 4:
		return "史诗"
	default:
		return ""
	}
}

// randomOptionAllChoicesForEntry 返回 randomoption.lst 里**全部属性**在该装备等级下的候选。
//
// 与 plan.Groups 的区别：Groups 是 PVF 里这件装备真正能洗出来的三组（通常 9–23 个），
// 而这里是 GM 强制指定用的超集 —— 包含防具专属的无等级属性（破武器/毁伤/致命/猛击/
// 迅击/吟唱/灵活）、职业克制属性、以及游戏里原本不出现在该部位的属性。
// 只跳过「目标等级下没有数值」的条目。
func (s *Server) randomOptionAllChoicesForEntry(source dnfpvf.Source, config *randomOptionConfig, entry itemEntry, rarity int64, level int64) []randomOptionChoice {
	if s == nil || s.randomOption == nil || config == nil {
		return nil
	}
	s.randomOption.mu.Lock()
	defer s.randomOption.mu.Unlock()
	if s.randomOption.checksum != config.Checksum {
		s.randomOption.resetLocked(config.Checksum)
	}
	if cached, ok := s.randomOption.allChoices[entry.ID]; ok {
		return cached
	}
	ids := make([]int64, 0, len(config.OptionPaths))
	for id := range config.OptionPaths {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })

	grades := config.GradeWeights[rarity]
	seen := make(map[int]bool, len(ids))
	out := make([]randomOptionChoice, 0, len(ids))
	for _, id := range ids {
		optionType, lowValue, highValue, err := randomOptionValueRange(source, config.OptionPaths[id], level)
		if err != nil || optionType <= 0 || optionType > 255 || seen[optionType] {
			continue
		}
		seen[optionType] = true
		choice := randomOptionChoice{
			Type:      optionType,
			Name:      randomOptionChoiceName(config, optionType),
			FullValue: randomOptionDecodeValue(randomOptionEncodeValue(highValue)),
			Gradeless: config.Gradeless[optionType] || len(grades) == 0,
			BaseLow:   randomOptionDecodeValue(randomOptionEncodeValue(lowValue)),
			BaseHigh:  randomOptionDecodeValue(randomOptionEncodeValue(highValue)),
		}
		if choice.Gradeless {
			flatLow := randomOptionDecodeValue(randomOptionEncodeValue(lowValue))
			flatHigh := randomOptionDecodeValue(randomOptionEncodeValue(highValue))
			if flatLow > flatHigh {
				flatLow, flatHigh = flatHigh, flatLow
			}
			choice.FullValue = flatHigh
			choice.Grades = []randomOptionGradeRange{{Low: flatLow, High: flatHigh}}
		} else {
			for _, grade := range grades {
				low, high := randomOptionGradeRangeFor(lowValue, highValue, grade)
				choice.Grades = append(choice.Grades, randomOptionGradeRange{
					Grade:  grade.Grade,
					Label:  grade.Label,
					Low:    low,
					High:   high,
					Weight: grade.Weight,
				})
			}
		}
		out = append(out, choice)
	}
	s.randomOption.allChoices[entry.ID] = out
	return out
}
