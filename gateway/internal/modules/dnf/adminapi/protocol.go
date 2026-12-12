// Package adminapi defines the private game-runtime management contract.
// It contains no web panel, database connection, scheduler or game transport.
package adminapi

import (
	"encoding/json"

	"dnf90.local/gateway/internal/modules/dnf/moderation"
	"dnf90.local/gateway/internal/modules/dnf/onlineevent"
	"dnf90.local/gateway/internal/modules/dnf/qqbinding"
	"dnf90.local/gateway/internal/modules/dnf/repository"
)

const Version = 1
const Path = "/api/game/admin"

type Request struct {
	InventoryEdit   *InventoryEditRequest  `json:"inventoryEdit,omitempty"`
	QQChange        *qqbinding.Change      `json:"qqChange,omitempty"`
	QQCheck         *qqbinding.CheckResult `json:"qqCheck,omitempty"`
	PasswordReset   *PasswordReset         `json:"passwordReset,omitempty"`
	QQAck           *moderation.QQAck      `json:"qqAck,omitempty"`
	QQ              string                 `json:"qq,omitempty"`
	QQSettings      *qqbinding.Settings    `json:"qqSettings,omitempty"`
	QQComplete      *qqbinding.Complete    `json:"qqComplete,omitempty"`
	QQQuery         *qqbinding.Query       `json:"qqQuery,omitempty"`
	ModerationQuery *moderation.Query      `json:"moderationQuery,omitempty"`
	BanChange       *moderation.BanChange  `json:"banChange,omitempty"`
	AccountID       string                 `json:"accountId,omitempty"`
	// 拍卖行假人：参数 / 特殊名录 / 品类定价 / 品类别查询条件
	// 全部按原始 JSON 透传到游戏服，网关不复制服务端的结构定义。
	// 字段名必须与游戏服 adminapi.Request 的 json 标签逐字一致
	// （服务端解码开了 DisallowUnknownFields，名字对不上会直接 400）。
	AuctionBot             json.RawMessage `json:"auctionBot,omitempty"`
	AuctionBotSpecials     json.RawMessage `json:"auctionBotSpecials,omitempty"`
	AuctionBotCatalog      json.RawMessage `json:"auctionBotCatalog,omitempty"`
	AuctionBotCatalogQuery json.RawMessage `json:"auctionBotCatalogQuery,omitempty"`
	// HotUpdate / GoldBuyback 是游戏数值热更新与托底收购扫描的私有请求。
	HotUpdate     json.RawMessage `json:"hotUpdate,omitempty"`
	GoldBuyback   json.RawMessage `json:"goldBuyback,omitempty"`
	// 特殊名录与品类定价各有独立版本号；参数走公共 Revision。
	SpecialsRevision uint64                      `json:"specialsRevision,omitempty"`
	CatalogRevision  uint64                      `json:"catalogRevision,omitempty"`
	Version          int                         `json:"version"`
	Action           string                      `json:"action"`
	CharacterID      uint16                      `json:"characterId,omitempty"`
	Revision         uint64                      `json:"revision,omitempty"`
	Changes          []onlineevent.ControlChange `json:"changes,omitempty"`
	ListType         byte                        `json:"listType,omitempty"`
	Slot             int16                       `json:"slot,omitempty"`
	Stack            *repository.ItemStack       `json:"stack,omitempty"`
}

type Response struct {
	InventoryEdit      *InventoryEditStatus         `json:"inventoryEdit,omitempty"`
	QQChecks           []qqbinding.Check            `json:"qqChecks,omitempty"`
	QQChanged          bool                         `json:"qqChanged,omitempty"`
	PasswordReset      *PasswordResetResult         `json:"passwordReset,omitempty"`
	ErrorCode          string                       `json:"errorCode,omitempty"`
	BanTargets         *moderation.BanTargets       `json:"banTargets,omitempty"`
	QQActions          []moderation.QQAction        `json:"qqActions,omitempty"`
	QQBlocked          bool                         `json:"qqBlocked,omitempty"`
	QQSettings         *qqbinding.Settings          `json:"qqSettings,omitempty"`
	QQBinding          *qqbinding.Binding           `json:"qqBinding,omitempty"`
	QQBindings         *qqbinding.Page              `json:"qqBindings,omitempty"`
	Clears             *moderation.ClearPage        `json:"clears,omitempty"`
	Bans               *moderation.BanPage          `json:"bans,omitempty"`
	Ban                *moderation.Ban              `json:"ban,omitempty"`
	ModerationAccounts *moderation.AccountPage      `json:"moderationAccounts,omitempty"`
	CharacterEdit      *CharacterEditStatus         `json:"characterEdit,omitempty"`
	AccountEdit        *AccountEditStatus           `json:"accountEdit,omitempty"`
	OnlineSnapshot     *OnlineSnapshot              `json:"onlineSnapshot,omitempty"`
	Version            int                          `json:"version"`
	OK                 bool                         `json:"ok"`
	Error              string                       `json:"error,omitempty"`
	Online             bool                         `json:"online"`
	Activities         *onlineevent.ControlSnapshot `json:"activities,omitempty"`
	PremiumTypes       []int64                      `json:"premiumTypes,omitempty"`
	CrystalCubeItemIDs [6]int64                     `json:"crystalCubeItemIds,omitempty"`
	StackRow           []byte                       `json:"stackRow,omitempty"`
	AuctionBot         json.RawMessage              `json:"auctionBot,omitempty"`
	// AuctionBotCatalogPage 是分类物品列表的查询结果（分页）。
	AuctionBotCatalogPage json.RawMessage `json:"auctionBotCatalogPage,omitempty"`
	HotUpdate             json.RawMessage `json:"hotUpdate,omitempty"`
	GoldBuyback           json.RawMessage `json:"goldBuyback,omitempty"`
}
