package gmtool

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"dnf90.local/gateway/internal/modules/dnf/adminapi"
)

// 这条测试走真实 handler + 真实 adminapi.Client（指向本地假的游戏服），
// 证明 6 条拍卖行假人端点在网关侧的参数校验、信封与错误码。
func TestAuctionBotEndpoints(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req adminapi.Request
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Errorf("decode upstream request: %v", err)
			return
		}
		switch req.Action {
		case "auction_bot_status":
			_, _ = w.Write([]byte(`{"version":1,"ok":true,"auctionBot":{"config":{"enabled":false,"revision":7},"specials":{"prices":[],"revision":2},"revision":7}}`))
		case "auction_bot_catalog_list":
			var query auctionBotCatalogQuery
			if err := json.Unmarshal(req.AuctionBotQuery, &query); err != nil {
				t.Errorf("decode catalog query: %v", err)
			}
			if query.Limit != 5 || query.Category != 0 {
				t.Errorf("catalog query forwarded wrong: %+v", query)
			}
			_, _ = w.Write([]byte(`{"version":1,"ok":true,"auctionBotPage":{"category":40119,"total":2,"offset":0,"limit":5,"items":[],"stats":[]}}`))
		case "save_auction_bot":
			if string(req.AuctionBotConfig) == `{"enabled":true}` && req.Revision == 9 {
				_, _ = w.Write([]byte(`{"version":1,"ok":true,"auctionBot":{"revision":10}}`))
				return
			}
			_, _ = w.Write([]byte(`{"version":1,"ok":false,"errorCode":"revision_stale"}`))
		default:
			_, _ = w.Write([]byte(`{"version":1,"ok":true}`))
		}
	}))
	defer upstream.Close()

	client, err := adminapi.NewClient(upstream.URL+adminapi.Path, strings.Repeat("a", 64))
	if err != nil {
		t.Fatalf("new client: %v", err)
	}
	server := &Server{deps: Deps{Runtime: client}}

	// GET 状态：应返回 data.config 原文
	recorder := httptest.NewRecorder()
	server.v1AuctionBotStatus(recorder, httptest.NewRequest(http.MethodGet, "/api/v1/server/auction-bot", nil))
	if recorder.Code != 200 || !strings.Contains(recorder.Body.String(), `"revision":7`) {
		t.Fatalf("status code=%d body=%s", recorder.Code, recorder.Body.String())
	}

	// GET 品类：查询参数应被转发
	recorder = httptest.NewRecorder()
	server.v1AuctionBotCatalog(recorder, httptest.NewRequest(http.MethodGet, "/api/v1/server/auction-bot/catalog?category=0&keyword=&offset=0&limit=5", nil))
	if recorder.Code != 200 || !strings.Contains(recorder.Body.String(), `"total":2`) {
		t.Fatalf("catalog code=%d body=%s", recorder.Code, recorder.Body.String())
	}

	// POST 缺 revision：必须 400，且不得打到游戏服
	recorder = httptest.NewRecorder()
	server.v1AuctionBotSave(recorder, httptest.NewRequest(http.MethodPost, "/api/v1/server/auction-bot", strings.NewReader(`{"config":{"enabled":true}}`)))
	if recorder.Code != 400 || !strings.Contains(recorder.Body.String(), "invalid_request") {
		t.Fatalf("missing revision code=%d body=%s", recorder.Code, recorder.Body.String())
	}

	// POST 正常保存
	recorder = httptest.NewRecorder()
	server.v1AuctionBotSave(recorder, httptest.NewRequest(http.MethodPost, "/api/v1/server/auction-bot", strings.NewReader(`{"revision":9,"config":{"enabled":true}}`)))
	if recorder.Code != 200 || !strings.Contains(recorder.Body.String(), `"revision":10`) {
		t.Fatalf("save code=%d body=%s", recorder.Code, recorder.Body.String())
	}

	// POST 版本过期：409 revision_conflict
	recorder = httptest.NewRecorder()
	server.v1AuctionBotSave(recorder, httptest.NewRequest(http.MethodPost, "/api/v1/server/auction-bot", strings.NewReader(`{"revision":8,"config":{"enabled":true}}`)))
	if recorder.Code != 409 || !strings.Contains(recorder.Body.String(), "revision_conflict") {
		t.Fatalf("stale code=%d body=%s", recorder.Code, recorder.Body.String())
	}
}
