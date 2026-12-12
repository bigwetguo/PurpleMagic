package gmtool

// 魔法封印（random option）PVF 解析。
//
// 权威语义来自游戏服的 dnfbridge/random_option_pvf.go（同一份 90CN PVF），
// GM 面板只读同样这五张表，保证"面板里能选的属性 = 游戏里能抽到的属性"：
//
//	etc/randomoption/randomizedoptionoverall2.etc  [postfix] 属性名 / [choose postfix] 档位百分比
//	                                              [postfix grade modification] 档位权重与区间
//	                                              [gradeless postfix] 无档位属性
//	                                              [unable to modify postfix grade] 不可改档位属性
//	etc/randomoption/optionquantity.etc            条数权重（[common]/[unique]）
//	etc/randomoption/optiongroupselection.etc      装备 → 3 个属性组的映射
//	etc/randomoption/optiongrouping.etc            属性组 → 属性 id + 权重
//	etc/randomoption/randomoption.lst              属性 id → 属性数值文件
//
// 与游戏服的差别只有两处，都是为了"GM 直接编辑"：
//  1. 候选池用 initial（[choose option group]）与 modified（[modified option selection]）
//     的并集 —— 玩家装备上已经洗出来的属性必须在面板里选得回来；
//  2. 不读金币/材料成本（GM 操作不扣费）。

import (
	"errors"
	"fmt"
	"math"
	"path"
	"sort"
	"strings"
	"sync"

	dnfpvf "dnf90.local/gateway/internal/modules/dnf/pvf"
)

const (
	randomOptionOverallPVFPath  = "etc/randomoption/randomizedoptionoverall2.etc"
	randomOptionQuantityPVFPath = "etc/randomoption/optionquantity.etc"
	randomOptionSelectPVFPath   = "etc/randomoption/optiongroupselection.etc"
	randomOptionGroupingPVFPath = "etc/randomoption/optiongrouping.etc"
	randomOptionListPVFPath     = "etc/randomoption/randomoption.lst"

	// randomOptionMaximumCount 是 0x77 行里封印属性区能放的最大条数
	// （inventory/owner_random_option.go 的 randomOptionMaximumCount）。
	randomOptionMaximumCount = 3
)

// randomOptionGradeLabel 把档位序号映射成游戏里的显示字母。
// [choose postfix] 的区间是 0-25→1、25-50→2、50-75→3、75-100→4，
// 与 [postfix] 的 `[名 : C] [名 : B] [名 : A] [名 : S]` 顺序一致：1=C … 4=S。
func randomOptionGradeLabel(grade int) string {
	switch grade {
	case 1:
		return "C"
	case 2:
		return "B"
	case 3:
		return "A"
	case 4:
		return "S"
	default:
		return ""
	}
}

type randomOptionGradeWeight struct {
	Grade  int   `json:"grade"`
	Label  string `json:"label"`
	Low    int   `json:"low"`
	High   int   `json:"high"`
	Weight int64 `json:"weight"`
}

type randomOptionWeightedQuantity struct {
	Quantity int
	Weight   int64
}

type randomOptionWeightedID struct {
	OptionID int64
	Weight   int64
}

// randomOptionConfig 是五张表解析后的只读快照。
type randomOptionConfig struct {
	Quantity       map[int64][]randomOptionWeightedQuantity
	InitialSelect  map[int64]map[string][3]int64
	ModifiedSelect map[int64]map[string][3]int64
	Groups         map[int64][]randomOptionWeightedID
	OptionPaths    map[int64]string
	GradeWeights   map[int64][]randomOptionGradeWeight
	ChooseBounds   []randomOptionGradeWeight
	PostfixNames   map[int]string
	Gradeless      map[int]bool
	UnableModify   map[int]bool
	Checksum       string
}

// randomOptionGradeRange 是一个属性在某个档位下的 value1 字节区间（已按有符号解释）。
type randomOptionGradeRange struct {
	Grade  int   `json:"grade"`
	Label  string `json:"label"`
	Low    int   `json:"low"`
	High   int   `json:"high"`
	Weight int64 `json:"weight"`
}

// randomOptionChoice 是一个可选的封印属性（同一 type 的四个档位合成一项）。
type randomOptionChoice struct {
	Type      int                     `json:"type"`
	Name      string                  `json:"name"`
	FullValue int                     `json:"fullValue"`
	Gradeless bool                    `json:"gradeless"`
	Grades    []randomOptionGradeRange `json:"grades"`
	// BaseLow / BaseHigh 是 PVF 里该属性的两个端点（有符号解码后，可能倒挂，
	// 例如「集中」是 -4 / -6）。档位判定用百分比插值，必须知道原始端点方向。
	BaseLow  int `json:"baseLow,omitempty"`
	BaseHigh int `json:"baseHigh,omitempty"`
}

type randomOptionGroup struct {
	Index   int                  `json:"index"`
	Choices []randomOptionChoice `json:"choices"`
}

// randomOptionPlan 是一件装备的完整封印编辑面。
type randomOptionPlan struct {
	Supported    bool                  `json:"supported"`
	Reason       string                `json:"reason,omitempty"`
	ItemID       uint32                `json:"itemTemplateId"`
	Name         string                `json:"name"`
	PVFPath      string                `json:"pvfPath,omitempty"`
	Rarity       int64                 `json:"rarity,omitempty"`
	RarityLabel  string                `json:"rarityLabel,omitempty"`
	MinimumLevel int64                 `json:"minimumLevel,omitempty"`
	MaxCount     int                   `json:"maxCount"`
	Grades       []randomOptionGradeWeight `json:"grades,omitempty"`
	Groups       []randomOptionGroup   `json:"groups,omitempty"`
}

var errRandomOptionUnsupported = errors.New("该装备没有魔法封印属性")

// randomOptionStore 缓存解析结果。PVF 切换（checksum 变化）时整份丢弃。
type randomOptionStore struct {
	mu         sync.Mutex
	checksum   string
	config     *randomOptionConfig
	configErr  error
	plans      map[uint32]*randomOptionPlan
	planErrors map[uint32]error
	// allChoices 是「全表」候选（randomoption.lst 全部属性），按 itemID 缓存。
	// 它是 GM 强制指定用的，不属于该装备的原生属性组，所以单独存。
	allChoices map[uint32][]randomOptionChoice
}

func newRandomOptionStore() *randomOptionStore {
	return &randomOptionStore{
		plans:      make(map[uint32]*randomOptionPlan),
		planErrors: make(map[uint32]error),
		allChoices: make(map[uint32][]randomOptionChoice),
	}
}

func (s *randomOptionStore) resetLocked(checksum string) {
	if s.checksum == checksum {
		return
	}
	s.checksum = checksum
	s.config = nil
	s.configErr = nil
	s.plans = make(map[uint32]*randomOptionPlan)
	s.planErrors = make(map[uint32]error)
	s.allChoices = make(map[uint32][]randomOptionChoice)
}

// randomOptionConfigFor 读并缓存五张表。失败同样缓存（与 pvfCache 其余条目一致）。
func (s *Server) randomOptionConfigFor(source dnfpvf.Source) (*randomOptionConfig, error) {
	if s == nil || s.randomOption == nil {
		return nil, errors.New("random option store is unavailable")
	}
	if source == nil {
		return nil, dnfpvf.ErrSourceRequired
	}
	checksum := itemIndexSourceChecksum(source)
	s.randomOption.mu.Lock()
	defer s.randomOption.mu.Unlock()
	s.randomOption.resetLocked(checksum)
	if s.randomOption.config != nil || s.randomOption.configErr != nil {
		return s.randomOption.config, s.randomOption.configErr
	}
	config, err := loadRandomOptionConfig(source)
	if err != nil {
		s.randomOption.configErr = err
		return nil, err
	}
	config.Checksum = checksum
	s.randomOption.config = config
	return config, nil
}

func loadRandomOptionConfig(source dnfpvf.Source) (*randomOptionConfig, error) {
	if source == nil {
		return nil, dnfpvf.ErrSourceRequired
	}
	overall, err := readRandomOptionDocument(source, randomOptionOverallPVFPath)
	if err != nil {
		return nil, err
	}
	quantity, err := readRandomOptionDocument(source, randomOptionQuantityPVFPath)
	if err != nil {
		return nil, err
	}
	selection, err := readRandomOptionDocument(source, randomOptionSelectPVFPath)
	if err != nil {
		return nil, err
	}
	grouping, err := readRandomOptionDocument(source, randomOptionGroupingPVFPath)
	if err != nil {
		return nil, err
	}
	list, err := readRandomOptionDocument(source, randomOptionListPVFPath)
	if err != nil {
		return nil, err
	}

	config := &randomOptionConfig{
		Quantity:       parseRandomOptionQuantities(quantity),
		InitialSelect:  make(map[int64]map[string][3]int64),
		ModifiedSelect: make(map[int64]map[string][3]int64),
		Groups:         parseRandomOptionGroups(grouping),
		OptionPaths:    make(map[int64]string),
		GradeWeights:   parseRandomOptionGradeWeights(overall),
		ChooseBounds:   parseRandomOptionChooseBounds(overall),
		PostfixNames:   parseRandomOptionPostfixNames(overall),
		Gradeless:      parseRandomOptionIntSet(overall, "gradeless postfix"),
		UnableModify:   parseRandomOptionIntSet(overall, "unable to modify postfix grade"),
	}
	parseRandomOptionSelections(selection, config.InitialSelect, config.ModifiedSelect)
	for _, entry := range dnfpvf.ParseList(list) {
		if entry.ID <= 0 || strings.TrimSpace(entry.Path) == "" {
			continue
		}
		config.OptionPaths[entry.ID] = path.Clean(path.Join(path.Dir(randomOptionListPVFPath), entry.Path))
	}
	if len(config.Quantity[2]) == 0 || len(config.Quantity[3]) == 0 {
		return nil, fmt.Errorf("random-option quantity config missing rare or unique weights")
	}
	if len(config.InitialSelect) == 0 || len(config.Groups) == 0 || len(config.OptionPaths) == 0 {
		return nil, fmt.Errorf("random-option config incomplete: initial=%d groups=%d options=%d",
			len(config.InitialSelect), len(config.Groups), len(config.OptionPaths))
	}
	if len(config.GradeWeights[2]) == 0 && len(config.GradeWeights[3]) == 0 {
		return nil, fmt.Errorf("random-option grade weights missing")
	}
	return config, nil
}

func readRandomOptionDocument(source dnfpvf.Source, documentPath string) (*dnfpvf.Document, error) {
	text, err := source.ReadText(documentPath)
	if err != nil {
		return nil, fmt.Errorf("读取 %s 失败: %w", documentPath, err)
	}
	document, err := dnfpvf.Parse(documentPath, text)
	if err != nil {
		return nil, fmt.Errorf("解析 %s 失败: %w", documentPath, err)
	}
	return document, nil
}

func parseRandomOptionQuantities(document *dnfpvf.Document) map[int64][]randomOptionWeightedQuantity {
	out := make(map[int64][]randomOptionWeightedQuantity, 2)
	for _, section := range document.Sections {
		var rarity int64
		switch randomOptionSectionKey(section.Name) {
		case "common":
			rarity = 2
		case "unique":
			rarity = 3
		default:
			continue
		}
		values := randomOptionSectionInts(document, section)
		for index := 0; index+1 < len(values); index += 2 {
			quantity, weight := values[index], values[index+1]
			if quantity >= 1 && quantity <= randomOptionMaximumCount && weight > 0 {
				out[rarity] = append(out[rarity], randomOptionWeightedQuantity{Quantity: int(quantity), Weight: weight})
			}
		}
	}
	return out
}

// parseRandomOptionSelections 解析两张「装备 → 3 个属性组」的表。
// 行格式（运行时 PVF）：`<装备键> 1 3 <组ID> <组ID> <组ID> ...`，前面还有 rarity 与 -1 标记；
// 与游戏服 parseCurrentRandomOptionSelections 的判据一致：只取前三枚 1000 段整数。
func parseRandomOptionSelections(document *dnfpvf.Document, initial, modified map[int64]map[string][3]int64) {
	for _, section := range document.Sections {
		key := randomOptionSectionKey(section.Name)
		var target map[int64]map[string][3]int64
		switch {
		case strings.Contains(key, "modified option selection"):
			target = modified
		case strings.Contains(key, "choose option group"):
			target = initial
		default:
			continue
		}
		values := randomOptionSectionValues(document, section)
		for index, value := range values {
			if value.text == "" || index < 2 || index+1 >= len(values) {
				continue
			}
			rarity, rarityOK := values[index-2].integer()
			marker, markerOK := values[index-1].integer()
			if !rarityOK || !markerOK || marker != -1 || (rarity != 2 && rarity != 3) {
				continue
			}
			var groups [3]int64
			groupCount := 0
			for cursor := index + 1; cursor < len(values) && groupCount < len(groups); cursor++ {
				group, ok := values[cursor].integer()
				if ok && group >= 1000 && group < 2000 {
					groups[groupCount] = group
					groupCount++
				}
			}
			if groupCount != len(groups) {
				continue
			}
			equipmentKey := normalizeRandomOptionKey(value.text)
			if equipmentKey == "" {
				continue
			}
			if target[rarity] == nil {
				target[rarity] = make(map[string][3]int64)
			}
			target[rarity][equipmentKey] = groups
		}
	}
}

func parseRandomOptionGroups(document *dnfpvf.Document) map[int64][]randomOptionWeightedID {
	out := make(map[int64][]randomOptionWeightedID)
	for _, section := range document.Sections {
		if randomOptionSectionKey(section.Name) != "option group" {
			continue
		}
		values := randomOptionSectionInts(document, section)
		if len(values) < 3 {
			continue
		}
		groupID := values[0]
		for index := 1; index+1 < len(values); index += 2 {
			optionID, weight := values[index], values[index+1]
			if groupID > 0 && optionID > 0 && weight > 0 {
				out[groupID] = append(out[groupID], randomOptionWeightedID{OptionID: optionID, Weight: weight})
			}
		}
	}
	return out
}

// parseRandomOptionGradeWeights 解析 [postfix grade modification]：
// 每行 5 个数 `rarity grade low high weight`（low/high 是百分比）。
func parseRandomOptionGradeWeights(document *dnfpvf.Document) map[int64][]randomOptionGradeWeight {
	out := make(map[int64][]randomOptionGradeWeight, 2)
	for _, section := range document.Sections {
		if randomOptionSectionKey(section.Name) != "postfix grade modification" {
			continue
		}
		values := randomOptionSectionInts(document, section)
		for index := 0; index+4 < len(values); index += 5 {
			rarity, grade := values[index], values[index+1]
			low, high, weight := values[index+2], values[index+3], values[index+4]
			if (rarity != 2 && rarity != 3) || grade < 1 || grade > 4 || weight <= 0 || high < low {
				continue
			}
			out[rarity] = append(out[rarity], randomOptionGradeWeight{
				Grade:  int(grade),
				Label:  randomOptionGradeLabel(int(grade)),
				Low:    int(low),
				High:   int(high),
				Weight: weight,
			})
		}
	}
	return out
}

// parseRandomOptionChooseBounds 解析 [choose postfix]：三元组 `low high grade`。
func parseRandomOptionChooseBounds(document *dnfpvf.Document) []randomOptionGradeWeight {
	var out []randomOptionGradeWeight
	for _, section := range document.Sections {
		if randomOptionSectionKey(section.Name) != "choose postfix" {
			continue
		}
		values := randomOptionSectionInts(document, section)
		for index := 0; index+2 < len(values); index += 3 {
			low, high, grade := values[index], values[index+1], values[index+2]
			if grade < 1 || grade > 4 || high < low {
				continue
			}
			out = append(out, randomOptionGradeWeight{Grade: int(grade), Label: randomOptionGradeLabel(int(grade)), Low: int(low), High: int(high)})
		}
	}
	return out
}

// parseRandomOptionPostfixNames 解析 [postfix] 的 `id "名 : C" "名 : B" "名 : A" "名 : S" ...`。
func parseRandomOptionPostfixNames(document *dnfpvf.Document) map[int]string {
	out := make(map[int]string, 256)
	for _, section := range document.Sections {
		if randomOptionSectionKey(section.Name) != "postfix" {
			continue
		}
		values := randomOptionSectionValues(document, section)
		for index := 0; index+1 < len(values); index++ {
			id, ok := values[index].integer()
			if !ok || id <= 0 || id > 255 {
				continue
			}
			if _, isNumber := values[index+1].integer(); isNumber {
				continue
			}
			name := randomOptionDisplayName(values[index+1].text)
			if name == "" {
				continue
			}
			if _, exists := out[int(id)]; !exists {
				out[int(id)] = name
			}
		}
	}
	return out
}

func parseRandomOptionIntSet(document *dnfpvf.Document, sectionName string) map[int]bool {
	out := make(map[int]bool)
	for _, section := range document.Sections {
		if randomOptionSectionKey(section.Name) != sectionName {
			continue
		}
		for _, value := range randomOptionSectionInts(document, section) {
			if value > 0 && value <= 255 {
				out[int(value)] = true
			}
		}
	}
	return out
}

// randomOptionDisplayName 把 `[武力 : C]` / `[破武器]` 归一成 `武力` / `破武器`。
func randomOptionDisplayName(raw string) string {
	text := strings.TrimSpace(raw)
	text = strings.Trim(text, "`'\"")
	text = strings.TrimSpace(text)
	text = strings.TrimPrefix(text, "[")
	text = strings.TrimSuffix(text, "]")
	text = strings.TrimSpace(text)
	if index := strings.LastIndex(text, ":"); index >= 0 {
		suffix := strings.TrimSpace(text[index+1:])
		if len(suffix) == 1 && strings.ContainsAny(suffix, "SABC") {
			text = strings.TrimSpace(text[:index])
		}
	}
	return text
}

func randomOptionSectionKey(value string) string {
	return strings.ToLower(strings.TrimSpace(value))
}

func normalizeRandomOptionKey(value string) string {
	value = strings.ToLower(strings.TrimSpace(value))
	value = strings.Trim(value, "`[](){}<> ")
	value = strings.ReplaceAll(value, "_", "")
	value = strings.ReplaceAll(value, "-", "")
	value = strings.ReplaceAll(value, " ", "")
	return value
}

type randomOptionValue struct {
	text      string
	intValue  int64
	isInteger bool
}

func (v randomOptionValue) integer() (int64, bool) { return v.intValue, v.isInteger }

func randomOptionSectionValues(document *dnfpvf.Document, section dnfpvf.Section) []randomOptionValue {
	if document == nil || section.Start < 0 || section.Start > section.End || section.End > len(document.Tokens) {
		return nil
	}
	values := make([]randomOptionValue, 0, section.End-section.Start)
	for _, token := range document.Tokens[section.Start:section.End] {
		switch token.Kind {
		case dnfpvf.TokenInt:
			values = append(values, randomOptionValue{text: token.Value, intValue: token.Int, isInteger: true})
		case dnfpvf.TokenString, dnfpvf.TokenIdent:
			values = append(values, randomOptionValue{text: token.Value})
		}
	}
	return values
}

func randomOptionSectionInts(document *dnfpvf.Document, section dnfpvf.Section) []int64 {
	values := randomOptionSectionValues(document, section)
	ints := make([]int64, 0, len(values))
	for _, value := range values {
		if integer, ok := value.integer(); ok {
			ints = append(ints, integer)
		}
	}
	return ints
}

func randomOptionSectionNumbers(document *dnfpvf.Document, section dnfpvf.Section) []float64 {
	if document == nil || section.Start < 0 || section.Start > section.End || section.End > len(document.Tokens) {
		return nil
	}
	values := make([]float64, 0, section.End-section.Start)
	for _, token := range document.Tokens[section.Start:section.End] {
		switch token.Kind {
		case dnfpvf.TokenInt:
			values = append(values, float64(token.Int))
		case dnfpvf.TokenFloat:
			values = append(values, token.Float)
		}
	}
	return values
}

// randomOptionEquipmentKeys 与游戏服 currentRandomOptionEquipmentKeys 同口径：
// 先用 [equipment type]，再按 PVF 路径补武器/防具的短键。
func randomOptionEquipmentKeys(pvfPath string, equipmentType string) []string {
	keys := make(map[string]struct{})
	add := func(value string) {
		if normalized := normalizeRandomOptionKey(value); normalized != "" {
			keys[normalized] = struct{}{}
		}
	}
	add(equipmentType)
	segments := strings.Split(strings.ToLower(strings.ReplaceAll(pvfPath, "\\", "/")), "/")
	for index, segment := range segments {
		switch segment {
		case "weapon":
			if index+1 < len(segments) {
				weapon := normalizeRandomOptionKey(segments[index+1])
				add(weapon)
				switch weapon {
				case "boxglove":
					add("bglove")
				case "hsword":
					add("lswd")
				case "beamsword":
					add("beamswd")
				case "twinsword":
					add("twinswd")
				case "chakram":
					add("chakraweapon")
				}
			}
		case "cloth", "leather", "larmor", "harmor", "plate":
			prefix := map[string]string{"cloth": "cl", "leather": "lt", "larmor": "la", "harmor": "ha", "plate": "mt"}[segment]
			add(prefix + normalizeRandomOptionKey(equipmentType))
			if index > 0 && !strings.HasSuffix(segments[index-1], ".equ") {
				add(prefix + normalizeRandomOptionKey(segments[index-1]))
			}
			if index+1 < len(segments) && !strings.HasSuffix(segments[index+1], ".equ") {
				add(prefix + normalizeRandomOptionKey(segments[index+1]))
			}
		}
	}
	out := make([]string, 0, len(keys))
	for key := range keys {
		out = append(out, key)
	}
	sort.Strings(out)
	return out
}

func randomOptionSelectedGroups(entries map[string][3]int64, keys []string) ([3]int64, string, bool) {
	for _, key := range keys {
		if groups, ok := entries[key]; ok {
			return groups, key, true
		}
	}
	return [3]int64{}, "", false
}

// randomOptionEncodeValue 与游戏服 encodeCurrentRandomOptionNumber 同口径：
// 负数按 int8 二补码、小数向零截断、越界饱和。
func randomOptionEncodeValue(value float64) byte {
	encoded := math.Trunc(value)
	if math.IsNaN(encoded) || math.IsInf(encoded, 0) {
		return 0
	}
	if encoded < math.MinInt8 {
		encoded = math.MinInt8
	}
	if encoded > math.MaxUint8 {
		encoded = math.MaxUint8
	}
	if encoded < 0 {
		return byte(int8(int64(encoded)))
	}
	return byte(encoded)
}

// randomOptionDecodeValue 把行里的字节按有符号解释（0xFE → -2）。
func randomOptionDecodeValue(raw byte) int {
	return int(int8(raw))
}

// randomOptionValueRange 读一个属性文件在目标等级下的两个端点值（有符号 float）。
// 口径与游戏服 resolveCurrentRandomOptionValueRange 一致：取 ≤ 目标等级的最大 [level] 段，
// 段内最后一个子段的最后两个数字。
func randomOptionValueRange(source dnfpvf.Source, optionPath string, targetLevel int64) (int, float64, float64, error) {
	document, err := readRandomOptionDocument(source, optionPath)
	if err != nil {
		return 0, 0, 0, err
	}
	optionID, found := document.Int("option")
	if !found || optionID <= 0 || optionID > math.MaxUint8 {
		return 0, 0, 0, fmt.Errorf("%s 的 [option] 不是 1..255（读到 %d）", optionPath, optionID)
	}
	dungeonStart, dungeonEnd := -1, len(document.Sections)
	for index, section := range document.Sections {
		name := randomOptionSectionKey(section.Name)
		if dungeonStart < 0 {
			if name == "dungeon" {
				dungeonStart = index + 1
			}
			continue
		}
		if name == "/dungeon" {
			dungeonEnd = index
			break
		}
	}
	if dungeonStart < 0 || dungeonStart > dungeonEnd {
		return 0, 0, 0, fmt.Errorf("%s 缺少 [dungeon] 数值块", optionPath)
	}
	bestLevel := int64(-1)
	var bestValues []float64
	elementProperty, categorical := randomOptionElementProperty(optionID)
	for index := dungeonStart; index < dungeonEnd; index++ {
		section := document.Sections[index]
		if randomOptionSectionKey(section.Name) != "level" {
			continue
		}
		levelValues := randomOptionSectionInts(document, section)
		if len(levelValues) == 0 || levelValues[0] < 0 || levelValues[0] > targetLevel || levelValues[0] < bestLevel {
			continue
		}
		var values []float64
		var elementValues []string
		for cursor := index + 1; cursor < dungeonEnd; cursor++ {
			name := randomOptionSectionKey(document.Sections[cursor].Name)
			if name == "level" || name == "/level" {
				break
			}
			values = append(values, randomOptionSectionNumbers(document, document.Sections[cursor])...)
			if name == "elemental property" || name == "/elemental property" {
				for _, value := range randomOptionSectionValues(document, document.Sections[cursor]) {
					if !value.isInteger && strings.TrimSpace(value.text) != "" {
						elementValues = append(elementValues, normalizeRandomOptionKey(value.text))
					}
				}
			}
		}
		if categorical {
			if len(elementValues) == 2 && elementValues[0] == elementProperty && elementValues[1] == elementProperty {
				bestLevel = levelValues[0]
				bestValues = []float64{1, 1}
			}
			continue
		}
		if len(values) >= 2 {
			bestLevel = levelValues[0]
			bestValues = values[len(values)-2:]
		}
	}
	if bestLevel < 0 || len(bestValues) != 2 {
		return 0, 0, 0, fmt.Errorf("%s 在等级 %d 下没有数值", optionPath, targetLevel)
	}
	return int(optionID), bestValues[0], bestValues[1], nil
}

// randomOptionElementProperty 与游戏服同一份封闭清单（四种元素攻击用文本端点表示）。
func randomOptionElementProperty(optionID int64) (string, bool) {
	switch optionID {
	case 244:
		return "fireelement", true
	case 245:
		return "waterelement", true
	case 246:
		return "darkelement", true
	case 247:
		return "lightelement", true
	default:
		return "", false
	}
}

// randomOptionGradeRangeFor 计算某档位下的 value1 字节区间（与游戏服同一算式）。
// 正数属性按「占上限的百分比」，含负端点时按区间线性插值 —— 负数的上限靠近 0。
func randomOptionGradeRangeFor(lowValue, highValue float64, bounds randomOptionGradeWeight) (int, int) {
	var gradeLow, gradeHigh float64
	if lowValue >= 0 {
		gradeLow = highValue * float64(bounds.Low) / 100
		gradeHigh = highValue * float64(bounds.High) / 100
	} else {
		span := highValue - lowValue
		gradeLow = lowValue + span*float64(bounds.Low)/100
		gradeHigh = lowValue + span*float64(bounds.High)/100
	}
	minValue := math.Min(lowValue, highValue)
	maxValue := math.Max(lowValue, highValue)
	gradeLow = math.Min(math.Max(gradeLow, minValue), maxValue)
	gradeHigh = math.Min(math.Max(gradeHigh, minValue), maxValue)
	// 保留方向：负数属性（如「集中」-4 / -6）的高档端是更负的那一端，
	// 这里不能把两端拉平，否则 S 档会退化成和 C 档同一个值。
	return randomOptionDecodeValue(randomOptionEncodeValue(gradeLow)),
		randomOptionDecodeValue(randomOptionEncodeValue(gradeHigh))
}

// randomOptionGradeOf 按 value1 在属性区间里的位置反推档位（无档位属性返回 0）。
func randomOptionGradeOf(value1 int, lowValue, highValue float64, bounds []randomOptionGradeWeight) int {
	span := highValue - lowValue
	if math.Abs(span) < 1e-9 {
		return 0
	}
	percent := (float64(value1) - lowValue) / span * 100
	for _, bound := range bounds {
		if percent >= float64(bound.Low)-1e-9 && percent < float64(bound.High)+1e-9 {
			return bound.Grade
		}
	}
	return 0
}
