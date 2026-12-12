package gmtool

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"dnf90.local/gateway/internal/modules/dnf/adminapi"
)

const (
	hotUpdateBodyLimit         = 1 << 20
	goldBuybackDefaultPath     = "/data/hub/gold_consign_buyback.json"
	goldBuybackDefaultInterval = 60
)

type goldBuybackConfig struct {
	Enabled              bool    `json:"enabled"`
	DryRun               bool    `json:"dryRun"`
	GoldCeraPer500k      int64   `json:"goldCeraPer500k"`
	GoldBuyPriceMult     float64 `json:"goldBuyPriceMult"`
	GraceSeconds         int     `json:"graceSeconds"`
	ScanIntervalSeconds  int     `json:"scanIntervalSeconds"`
	GoldMaxBuyPerScan    int     `json:"goldMaxBuyPerScan"`
	DailyPerAccountLimit int     `json:"dailyPerAccountLimit"`
}

func defaultGoldBuybackConfig() goldBuybackConfig {
	return goldBuybackConfig{
		Enabled:              false,
		DryRun:               true,
		GoldCeraPer500k:      100,
		GoldBuyPriceMult:     1,
		GraceSeconds:         300,
		ScanIntervalSeconds:  goldBuybackDefaultInterval,
		GoldMaxBuyPerScan:    10,
		DailyPerAccountLimit: 10,
	}
}

type goldBuybackEnvelope struct {
	Revision uint64            `json:"revision"`
	Config   goldBuybackConfig `json:"config"`
}

type goldBuybackState struct {
	mu       sync.Mutex
	loaded   bool
	envelope goldBuybackEnvelope
}

func goldBuybackPath() string {
	if path := strings.TrimSpace(os.Getenv("DNFBRIDGE_GOLD_BUYBACK_PATH")); path != "" {
		return path
	}
	return goldBuybackDefaultPath
}

func normalizeGoldBuyback(cfg goldBuybackConfig) goldBuybackConfig {
	if cfg.GoldCeraPer500k < 0 {
		cfg.GoldCeraPer500k = 0
	}
	if cfg.GoldBuyPriceMult <= 0 {
		cfg.GoldBuyPriceMult = 1
	}
	if cfg.GraceSeconds < 0 {
		cfg.GraceSeconds = 0
	}
	if cfg.ScanIntervalSeconds < 5 {
		cfg.ScanIntervalSeconds = goldBuybackDefaultInterval
	}
	if cfg.ScanIntervalSeconds > 3600 {
		cfg.ScanIntervalSeconds = 3600
	}
	if cfg.GoldMaxBuyPerScan < 0 {
		cfg.GoldMaxBuyPerScan = 0
	}
	if cfg.GoldMaxBuyPerScan > 100 {
		cfg.GoldMaxBuyPerScan = 100
	}
	if cfg.DailyPerAccountLimit < 0 {
		cfg.DailyPerAccountLimit = 0
	}
	return cfg
}

func (s *Server) currentGoldBuyback() goldBuybackEnvelope {
	s.buyback.mu.Lock()
	defer s.buyback.mu.Unlock()
	if s.buyback.loaded {
		return s.buyback.envelope
	}
	envelope := goldBuybackEnvelope{Config: defaultGoldBuybackConfig()}
	raw, err := os.ReadFile(goldBuybackPath())
	if err == nil && len(raw) > 0 {
		var loaded goldBuybackEnvelope
		if json.Unmarshal(raw, &loaded) == nil && loaded.Revision > 0 {
			envelope = loaded
		} else {
			var direct goldBuybackConfig
			if json.Unmarshal(raw, &direct) == nil {
				envelope.Config = direct
			}
		}
	}
	envelope.Config = normalizeGoldBuyback(envelope.Config)
	s.buyback.envelope = envelope
	s.buyback.loaded = true
	return envelope
}

func (s *Server) saveGoldBuyback(cfg goldBuybackConfig) (uint64, error) {
	s.buyback.mu.Lock()
	defer s.buyback.mu.Unlock()
	current := s.buyback.envelope
	if !s.buyback.loaded {
		// 解锁前不能调用 currentGoldBuyback（会重入同一把锁）。
		raw, err := os.ReadFile(goldBuybackPath())
		if err == nil && len(raw) > 0 {
			_ = json.Unmarshal(raw, &current)
		} else {
			current.Config = defaultGoldBuybackConfig()
		}
		current.Config = normalizeGoldBuyback(current.Config)
		s.buyback.loaded = true
	}
	current.Revision++
	current.Config = normalizeGoldBuyback(cfg)
	path := goldBuybackPath()
	if dir := filepath.Dir(path); dir != "." && dir != "" {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return 0, err
		}
	}
	raw, err := json.MarshalIndent(current, "", "  ")
	if err != nil {
		return 0, err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return 0, err
	}
	if err := os.Rename(tmp, path); err != nil {
		return 0, err
	}
	s.buyback.envelope = current
	return current.Revision, nil
}

func (s *Server) v1PVFAbyssRarity(w http.ResponseWriter, r *http.Request) {
	if s.deps.Runtime == nil {
		v1Fail(w, r, 503, "pvf_abyss_unavailable", "读取游戏服深渊稀有度表失败", true)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	response, err := s.deps.Runtime.Call(ctx, adminapi.Request{Action: "hot_update_abyss_read"})
	if err != nil || len(response.HotUpdate) == 0 {
		v1Fail(w, r, 503, "pvf_abyss_unavailable", "读取游戏服深渊稀有度表失败", true)
		return
	}
	v1Reply(w, r, 200, v1Envelope{Data: response.HotUpdate})
}

func (s *Server) v1HotUpdateList(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	state, err := s.callHotUpdate(ctx, nil)
	if err != nil {
		v1Fail(w, r, 503, "hot_update_unavailable", "游戏数值热更新接口暂不可用", true)
		return
	}
	v1Reply(w, r, 200, v1Envelope{Data: state})
}

func (s *Server) v1HotUpdateWrite(w http.ResponseWriter, r *http.Request, op string) {
	body, err := io.ReadAll(io.LimitReader(r.Body, hotUpdateBodyLimit+1))
	if err != nil || len(body) > hotUpdateBodyLimit {
		v1Fail(w, r, 400, "invalid_body", "请求内容过大或格式无效", false)
		return
	}
	var payload map[string]any
	if err := json.Unmarshal(body, &payload); err != nil || payload == nil {
		v1Fail(w, r, 400, "invalid_body", "请求格式无效", false)
		return
	}
	payload["op"] = op
	raw, err := json.Marshal(payload)
	if err != nil {
		v1Fail(w, r, 400, "invalid_body", "请求格式无效", false)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
	defer cancel()
	state, err := s.callHotUpdate(ctx, raw)
	if err != nil {
		v1Fail(w, r, 503, "hot_update_unavailable", "游戏数值热更新保存失败", true)
		return
	}
	v1Reply(w, r, 200, v1Envelope{Data: state})
}

func (s *Server) v1HotUpdateSellSet(w http.ResponseWriter, r *http.Request) {
	s.v1HotUpdateWrite(w, r, "sell")
}
func (s *Server) v1HotUpdateUpgradeSet(w http.ResponseWriter, r *http.Request) {
	s.v1HotUpdateWrite(w, r, "upgrade")
}
func (s *Server) v1HotUpdateEpicSet(w http.ResponseWriter, r *http.Request) {
	s.v1HotUpdateWrite(w, r, "epic")
}
func (s *Server) v1HotUpdateAbyssRaritySet(w http.ResponseWriter, r *http.Request) {
	s.v1HotUpdateWrite(w, r, "abyss")
}
func (s *Server) v1HotUpdateMagicBoxSet(w http.ResponseWriter, r *http.Request) {
	s.v1HotUpdateWrite(w, r, "magic")
}

func (s *Server) callHotUpdate(ctx context.Context, payload json.RawMessage) (json.RawMessage, error) {
	if s == nil || s.deps.Runtime == nil {
		return nil, errors.New("game runtime API unavailable")
	}
	action := "hot_update_get"
	if len(payload) > 0 {
		action = "hot_update_set"
	}
	response, err := s.deps.Runtime.Call(ctx, adminapi.Request{
		Action:    action,
		HotUpdate: payload,
	})
	if err != nil {
		return nil, err
	}
	if len(response.HotUpdate) == 0 {
		return nil, errors.New("game runtime returned empty hot-update state")
	}
	return response.HotUpdate, nil
}

func (s *Server) v1GoldConsignBuybackGet(w http.ResponseWriter, r *http.Request) {
	v1Reply(w, r, 200, v1Envelope{Data: s.currentGoldBuyback()})
}

func (s *Server) v1GoldConsignBuybackSet(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(io.LimitReader(r.Body, 64<<10))
	if err != nil {
		v1Fail(w, r, 400, "invalid_body", "请求格式无效", false)
		return
	}
	var envelope struct {
		Config *goldBuybackConfig `json:"config"`
	}
	var direct goldBuybackConfig
	if err := json.Unmarshal(body, &envelope); err != nil {
		v1Fail(w, r, 400, "invalid_body", "请求格式无效", false)
		return
	}
	if envelope.Config != nil {
		direct = *envelope.Config
	} else if err := json.Unmarshal(body, &direct); err != nil {
		v1Fail(w, r, 400, "invalid_body", "请求格式无效", false)
		return
	}
	revision, err := s.saveGoldBuyback(direct)
	if err != nil {
		s.cfg.Logger("gm-gold-buyback-save-failed", "error", err)
		v1Fail(w, r, 503, "buyback_persist_failed", "托底收购配置保存失败", true)
		return
	}
	v1Reply(w, r, 200, v1Envelope{Data: map[string]any{"revision": revision}})
}

func (s *Server) runGoldConsignBuyback(ctx context.Context) {
	if s == nil || s.deps.Runtime == nil {
		return
	}
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := s.scanGoldConsignBuyback(ctx); err != nil {
				s.cfg.Logger("gm-gold-consign-buyback-scan-failed", "error", err)
			}
		}
	}
}

func (s *Server) scanGoldConsignBuyback(parent context.Context) error {
	envelope := s.currentGoldBuyback()
	cfg := envelope.Config
	if !cfg.Enabled {
		return nil
	}
	s.buyback.mu.Lock()
	if time.Now().Before(s.nextBuybackScan) {
		s.buyback.mu.Unlock()
		return nil
	}
	s.nextBuybackScan = time.Now().Add(time.Duration(cfg.ScanIntervalSeconds) * time.Second)
	s.buyback.mu.Unlock()

	payload, err := json.Marshal(map[string]any{
		"revision":             envelope.Revision,
		"dryRun":               cfg.DryRun,
		"goldCeraPer500k":      cfg.GoldCeraPer500k,
		"goldBuyPriceMult":     cfg.GoldBuyPriceMult,
		"graceSeconds":         cfg.GraceSeconds,
		"goldMaxBuyPerScan":    cfg.GoldMaxBuyPerScan,
		"dailyPerAccountLimit": cfg.DailyPerAccountLimit,
	})
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(parent, 8*time.Second)
	defer cancel()
	response, err := s.deps.Runtime.Call(ctx, adminapi.Request{
		Action:      "gold_consign_buyback_scan",
		GoldBuyback: payload,
	})
	if err != nil {
		return err
	}
	if len(response.GoldBuyback) > 0 {
		s.cfg.Logger("gm-gold-consign-buyback-scan", "result", string(response.GoldBuyback))
	}
	return nil
}

func formatGoldBuybackError(err error) string {
	if err == nil {
		return ""
	}
	return fmt.Sprintf("%v", err)
}
