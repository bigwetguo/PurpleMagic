package gmtool

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"
)

// handleStatus 复刻 A21 的 /api/status。前端完全由它决定登录面板和工作区，
// 所以字段名必须齐全（缺字段会让页面停在“等待选择数据源”）。
func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	_, repoErr := s.repositories()
	ready := repoErr == nil
	authenticated := s.authenticated(r)

	var indexError any
	if err := s.items.failure(); err != nil {
		indexError = err.Error()
	}

	writeJSON(w, map[string]any{
		"configured":             true,
		"ready":                  ready,
		"loading":                !ready,
		"database":               s.cfg.DatabaseLabel,
		"pvf":                    s.cfg.PVFPath,
		"serverBin":              nil,
		"indexReady":             s.items.isReady(),
		"indexError":             indexError,
		"error":                  errorText(repoErr),
		"hasError":               repoErr != nil,
		"toolVersion":            ToolVersion,
		"schemaVersion":          nil,
		"baselineId":             BaselineID,
		"structureCompatible":    true,
		"migrationRequired":      false,
		"migrationBlocked":       false,
		"databaseUnusable":       repoErr != nil,
		"authenticationRequired": true,
		"authenticated":          authenticated,
		"canChangeSource":        false,
	})
}

type loginRequest struct {
	Password string `json:"password"`
	Remember bool   `json:"remember"`
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	body, ok := decodeBody[loginRequest](w, r)
	if !ok {
		return
	}
	ip := clientIP(r)
	if !s.allowLogin(ip) {
		writeFailure(w, "Token 尝试过于频繁，请稍后再试")
		return
	}
	expected := sha256Sum(s.cfg.Password)
	if s.cfg.LoginKeySHA256 != "" {
		raw, err := hex.DecodeString(s.cfg.LoginKeySHA256)
		if err != nil || len(raw) != len(expected) {
			writeFailure(w, "登录配置不可用")
			return
		}
		copy(expected[:], raw)
	}
	provided := sha256Sum(body.Password)
	// 固定密码 或 60 秒轮换口令，任一通过即可
	if !equalHash(expected, provided) && !gmOTPMatches(body.Password) {
		s.recordLoginFailure(ip)
		writeFailure(w, "Token 无效，请检查后重试")
		return
	}
	var token string
	var err error
	ttl := sessionTTL
	expires := time.Now().Add(ttl)
	if body.Remember {
		ttl = rememberedSessionTTL
		token, expires, err = s.startRememberedSession()
	} else {
		token, err = s.startSession()
	}
	if err != nil {
		writeFailure(w, "会话创建失败。")
		return
	}
	s.clearLoginFailures(ip)
	http.SetCookie(w, &http.Cookie{
		Name:     CookieName,
		Value:    token,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
		Secure:   r.TLS != nil,
		MaxAge:   int(ttl / time.Second),
		Expires:  expires,
	})
	writeOK(w, map[string]any{"authenticated": true})
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	if cookie, err := r.Cookie(CookieName); err == nil && cookie != nil {
		if err := s.endSession(cookie.Value); err != nil {
			writeFailure(w, "Token 记忆清除失败，请重试")
			return
		}
	}
	http.SetCookie(w, &http.Cookie{
		Name:     CookieName,
		Value:    "",
		Path:     "/",
		HttpOnly: true,
		Secure:   r.TLS != nil,
		SameSite: http.SameSiteStrictMode,
		MaxAge:   -1,
	})
	writeOK(w, nil)
}

func errorText(err error) any {
	if err == nil {
		return nil
	}
	text := strings.TrimSpace(err.Error())
	if text == "" {
		return nil
	}
	return text
}

// ===== 60 秒轮换口令 =====
//
// 种子来自环境变量 DNFBRIDGE_GM_OTP_SEED（为空则禁用）。
// 口令 = HMAC-SHA256(seed, floor(unix/60)) 前 4 字节，8 位大写十六进制。
// 同时接受上一窗口，容忍时钟漂移。

func gmOTPSeed() string {
	return strings.TrimSpace(os.Getenv("DNFBRIDGE_GM_OTP_SEED"))
}

func gmOTPCode(seed string, window int64) string {
	mac := hmac.New(sha256.New, []byte(seed))
	fmt.Fprintf(mac, "%d", window)
	sum := mac.Sum(nil)
	return strings.ToUpper(hex.EncodeToString(sum[:4]))
}

func gmOTPMatches(input string) bool {
	seed := gmOTPSeed()
	if seed == "" {
		return false
	}
	input = strings.ToUpper(strings.TrimSpace(input))
	if input == "" {
		return false
	}
	now := time.Now().Unix() / 60
	for _, w := range []int64{now, now - 1} {
		if hmac.Equal([]byte(input), []byte(gmOTPCode(seed, w))) {
			return true
		}
	}
	return false
}
