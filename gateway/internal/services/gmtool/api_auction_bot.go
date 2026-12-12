// api_auction_bot.go 把面板上的「拍卖行假人」页面翻译成游戏服的私有管理指令。
//
// 网关自己不落库、不解析参数结构：配置的唯一真相在游戏服的设置仓储里，
// 参数与名录都用 json.RawMessage 原样透传。这样游戏服以后加字段时，
// 网关不需要跟改，也不会因为字段名拼错而静默丢值。
//
// 路由注册见 api_v1.go：读走 mux、写走 writes，CSRF/写权限/超时/统一信封自动继承。
package gmtool

import (
	"encoding/json"
	"net/http"
	"strconv"

	"dnf90.local/gateway/internal/diagnostics"
	"dnf90.local/gateway/internal/modules/dnf/adminapi"
)

const auctionBotSpecialsBodyLimit = 512 * 1024

// v1ServerCall 执行一条游戏服管理指令，并把失败翻译成统一的错误信封。
//
// 本机网关副本里没有上游的共用助手，所以这里按既有约定补一份本地实现：
//   - 通道未接入、网络/协议失败（Response 里没有业务错误码）→ 503 可重试；
//   - 游戏服明确拒绝版本冲突（revision_stale）→ 409 不可重试；
//   - 游戏服判定请求非法（invalid_request）→ 400，消息用游戏服给的原文；
//   - 其余业务失败 → 503 可重试，避免把服务端内部错误暴露成 4xx；
//   - accept 判定回包里该有的字段是否齐全，缺了视同通道异常。
//
// 返回值 ok=false 时响应已经写完，调用方直接 return 即可。
func (s *Server) v1ServerCall(w http.ResponseWriter, r *http.Request, input adminapi.Request, accept func(adminapi.Response) bool) (adminapi.Response, bool) {
	if s.deps.Runtime == nil {
		v1Fail(w, r, 503, "game_api_unavailable", "当前服务未接入游戏管理通道", true)
		return adminapi.Response{}, false
	}
	done := diagnostics.Start(r.Context(), "auction-bot."+input.Action)
	response, err := s.deps.Runtime.Call(r.Context(), input)
	done(err)
	// adminapi.Client 把业务失败也折叠成 error，所以先看有没有业务错误码。
	if err != nil && response.ErrorCode == "" {
		diagnostics.Log(s.cfg.Logger, r.Context(), "gm-auction-bot-call-failed", err, "action", input.Action)
		v1Fail(w, r, 503, "game_api_unavailable", "游戏管理通道暂不可用，请稍后重试", true)
		return adminapi.Response{}, false
	}
	if !response.OK {
		switch response.ErrorCode {
		case "revision_stale":
			message := response.Error
			if message == "" {
				message = "配置已更新，请刷新后重试"
			}
			v1Fail(w, r, 409, "revision_conflict", message, false)
		case "invalid_request":
			message := response.Error
			if message == "" {
				message = "游戏服拒绝了本次请求，请刷新后重试"
			}
			v1Fail(w, r, 400, "invalid_request", message, false)
		default:
			diagnostics.Log(s.cfg.Logger, r.Context(), "gm-auction-bot-rejected", err, "action", input.Action, "error_code", response.ErrorCode)
			v1Fail(w, r, 503, "game_api_unavailable", "游戏服未确认本次操作，请稍后重试", true)
		}
		return adminapi.Response{}, false
	}
	if accept != nil && !accept(response) {
		diagnostics.Log(s.cfg.Logger, r.Context(), "gm-auction-bot-empty-reply", nil, "action", input.Action)
		v1Fail(w, r, 503, "game_api_unavailable", "游戏服务返回的内容不可读，请稍后重试", true)
		return adminapi.Response{}, false
	}
	return response, true
}

func (s *Server) v1ServerAuctionBot(w http.ResponseWriter, r *http.Request) {
	if s.deps.Runtime == nil {
		v1Fail(w, r, 503, "game_api_unavailable", "当前服务未接入游戏管理通道", true)
		return
	}
	result, ok := s.v1ServerCall(w, r, adminapi.Request{Action: "auction_bot_status"},
		func(res adminapi.Response) bool { return len(res.AuctionBot) > 0 })
	if !ok {
		return
	}
	v1Reply(w, r, 200, v1Envelope{Data: result.AuctionBot})
}

func (s *Server) v1ServerAuctionBotSave(w http.ResponseWriter, r *http.Request) {
	if s.deps.Runtime == nil {
		v1Fail(w, r, 503, "game_api_unavailable", "当前服务未接入游戏管理通道", true)
		return
	}
	var in struct {
		Revision *uint64         `json:"revision"`
		Config   json.RawMessage `json:"config"`
	}
	if !v1DecodeLimit(w, r, &in, auctionBotSpecialsBodyLimit) {
		return
	}
	if in.Revision == nil {
		v1Fail(w, r, 400, "invalid_request", "缺少配置版本，请刷新后重试", false)
		return
	}
	if len(in.Config) == 0 {
		v1Fail(w, r, 400, "invalid_request", "缺少拍卖行假人参数", false)
		return
	}
	result, ok := s.v1ServerCall(w, r, adminapi.Request{
		Action:     "save_auction_bot",
		Revision:   *in.Revision,
		AuctionBot: in.Config,
	}, func(res adminapi.Response) bool { return len(res.AuctionBot) > 0 })
	if !ok {
		return
	}
	v1Reply(w, r, 200, v1Envelope{Data: result.AuctionBot})
}

// v1ServerAuctionBotSpecials 读特殊名录。名录与参数同源，从状态视图里取。
func (s *Server) v1ServerAuctionBotSpecials(w http.ResponseWriter, r *http.Request) {
	if s.deps.Runtime == nil {
		v1Fail(w, r, 503, "game_api_unavailable", "当前服务未接入游戏管理通道", true)
		return
	}
	result, ok := s.v1ServerCall(w, r, adminapi.Request{Action: "auction_bot_status"},
		func(res adminapi.Response) bool { return len(res.AuctionBot) > 0 })
	if !ok {
		return
	}
	var view struct {
		Specials         json.RawMessage `json:"specials"`
		SpecialsRevision uint64          `json:"specialsRevision"`
	}
	if err := json.Unmarshal(result.AuctionBot, &view); err != nil || len(view.Specials) == 0 {
		s.cfg.Logger("gm-auction-bot-specials-invalid", "error", errString(err))
		v1Fail(w, r, 503, "game_api_unavailable", "游戏服务返回的名录不可读，请稍后重试", true)
		return
	}
	v1Reply(w, r, 200, v1Envelope{Data: view.Specials})
}

func (s *Server) v1ServerAuctionBotSpecialsSave(w http.ResponseWriter, r *http.Request) {
	if s.deps.Runtime == nil {
		v1Fail(w, r, 503, "game_api_unavailable", "当前服务未接入游戏管理通道", true)
		return
	}
	var in struct {
		Revision *uint64         `json:"revision"`
		Prices   json.RawMessage `json:"prices"`
	}
	if !v1DecodeLimit(w, r, &in, auctionBotSpecialsBodyLimit) {
		return
	}
	if in.Revision == nil {
		v1Fail(w, r, 400, "invalid_request", "缺少名录版本，请刷新后重试", false)
		return
	}
	if len(in.Prices) == 0 {
		// 空名录是合法的（清空覆盖价），所以只要求字段存在。
		in.Prices = json.RawMessage("[]")
	}
	payload, err := json.Marshal(map[string]json.RawMessage{"prices": in.Prices})
	if err != nil {
		v1Fail(w, r, 400, "invalid_request", "名录内容无效", false)
		return
	}
	result, ok := s.v1ServerCall(w, r, adminapi.Request{
		Action:             "save_auction_bot_specials",
		SpecialsRevision:   *in.Revision,
		AuctionBotSpecials: payload,
	}, func(res adminapi.Response) bool { return len(res.AuctionBot) > 0 })
	if !ok {
		return
	}
	v1Reply(w, r, 200, v1Envelope{Data: result.AuctionBot})
}

// ── 品类与定价 ────────────────────────────────────────────────────────────

// auctionBotCatalogBodyLimit 给整表品类定价留的上限。两万条 × 单条约 80 字节，
// 再算上 JSON 转义与中文名，8 MB 足够且能挡住误传的大文件。
const auctionBotCatalogBodyLimit = 8 * 1024 * 1024

// auctionBotCatalogQuery 是列表接口的查询参数。字段名必须与游戏服
// auctionbot.CatalogQuery 逐字一致：网关原样透传，名字对不上会被当成 0 值，
// 表现就是永远只返回全量第一页、筛选点了没反应。
type auctionBotCatalogQuery struct {
	Category uint16 `json:"category"`
	Keyword  string `json:"keyword,omitempty"`
	Offset   int    `json:"offset"`
	Limit    int    `json:"limit"`
}

// v1ServerAuctionBotCatalog 读「大类 → 物品」候选列表，把管理员已填的价格合并进去。
//
// 候选集由游戏服按上架链路的同一套判定算出来（可交易、封装要求、商店价、协议上限），
// 网关不筛也不猜：前端自己筛会和真正上架的结果对不上，勾了却看不到最费排查。
func (s *Server) v1ServerAuctionBotCatalog(w http.ResponseWriter, r *http.Request) {
	if s.deps.Runtime == nil {
		v1Fail(w, r, 503, "game_api_unavailable", "当前服务未接入游戏管理通道", true)
		return
	}
	qs := r.URL.Query()
	in := auctionBotCatalogQuery{Keyword: qs.Get("keyword")}
	for _, field := range []struct {
		name string
		dst  *int
	}{{"offset", &in.Offset}, {"limit", &in.Limit}} {
		raw := qs.Get(field.name)
		if raw == "" {
			continue
		}
		value, err := strconv.Atoi(raw)
		if err != nil || value < 0 {
			v1Fail(w, r, 400, "invalid_request", "分页参数无效，请刷新后重试", false)
			return
		}
		*field.dst = value
	}
	if raw := qs.Get("category"); raw != "" {
		value, err := strconv.Atoi(raw)
		if err != nil || value < 0 || value > 65535 {
			v1Fail(w, r, 400, "invalid_request", "品类编号无效", false)
			return
		}
		in.Category = uint16(value)
	}
	payload, err := json.Marshal(in)
	if err != nil {
		v1Fail(w, r, 400, "invalid_request", "查询条件无效", false)
		return
	}
	result, ok := s.v1ServerCall(w, r, adminapi.Request{
		Action:                 "auction_bot_catalog_list",
		AuctionBotCatalogQuery: payload,
	}, func(res adminapi.Response) bool { return len(res.AuctionBotCatalogPage) > 0 })
	if !ok {
		return
	}
	v1Reply(w, r, 200, v1Envelope{Data: result.AuctionBotCatalogPage})
}

// v1ServerAuctionBotCatalogSave 整表保存品类定价。
//
// 语义是「全量覆盖」而不是补丁：没提交的物品就等于不参与上架／收购。
// 版本号独立于参数和名录，三个面板可以各自保存、互不覆盖。
func (s *Server) v1ServerAuctionBotCatalogSave(w http.ResponseWriter, r *http.Request) {
	if s.deps.Runtime == nil {
		v1Fail(w, r, 503, "game_api_unavailable", "当前服务未接入游戏管理通道", true)
		return
	}
	var in struct {
		Revision *uint64         `json:"revision"`
		Catalog  json.RawMessage `json:"catalog"`
	}
	if !v1DecodeLimit(w, r, &in, auctionBotCatalogBodyLimit) {
		return
	}
	if in.Revision == nil {
		v1Fail(w, r, 400, "invalid_request", "缺少品类定价版本，请刷新后重试", false)
		return
	}
	if len(in.Catalog) == 0 {
		v1Fail(w, r, 400, "invalid_request", "缺少品类定价", false)
		return
	}
	result, ok := s.v1ServerCall(w, r, adminapi.Request{
		Action:            "save_auction_bot_catalog",
		CatalogRevision:   *in.Revision,
		AuctionBotCatalog: in.Catalog,
	}, func(res adminapi.Response) bool { return len(res.AuctionBot) > 0 })
	if !ok {
		return
	}
	v1Reply(w, r, 200, v1Envelope{Data: result.AuctionBot})
}

func errString(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}
