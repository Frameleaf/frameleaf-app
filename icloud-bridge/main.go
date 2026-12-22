package main

import (
	"bytes"
	"container/list"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/signal"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/rclone/rclone/backend/iclouddrive/api"
	"github.com/rclone/rclone/fs"
)

const revision = "be8d6044eacb843b74d335db0c5fbe09222031fe"
const maxBody = 2 << 20
const maxMetadata = 16 << 20

// Apple's iCloud.com web sign-in key (rclone's iclouddrive default). Apple's idmsa endpoint rejects
// any other value at the federate step with -24000 "Invalid client" (issue #914).
const appleClientID = "d39ba9916b7251055b22c7f910e2ea796ee65e98b2ddecea8f5dde8d9d1a815d"

const (
	// Credential actions (login, two-factor, device approval) an account may attempt per window.
	authAccountLimit = 10
	// Bounded in-memory cache of signed Apple CDN download URLs so multi-segment transfers of large
	// videos do not issue hundreds of redundant CloudKit records/lookup calls.
	urlCacheMaxEntries = 2048
	// Authentication actions of every kind, across every account, per window: the process-wide ceiling.
	authGlobalLimit = 300
	authWindow      = time.Minute
	// Consecutive upstream reconnections without forward progress before a download is abandoned.
	downloadReopenLimit = 4
	// Total upstream reconnections one download request may make, even while making progress.
	downloadTotalReopenLimit = 64
	// Sanitized bounds for forwarded Retry-After delays (seconds).
	minRetryAfterSeconds = 1
	maxRetryAfterSeconds = 3600
)

var urlCacheTTL = 10 * time.Minute

// A download is abandoned when no byte has moved in either direction for this long; there is no
// wall-clock ceiling, so a large original on a slow link completes as long as it keeps moving.
var downloadIdleTimeout = 2 * time.Minute

// How long safeClient waits for upstream response headers before timing out.
var responseHeaderTimeout = 60 * time.Second

// The pause before the one second try at opening a resource.
var openRetryDelay = time.Second

// FL-1956: Shared Album names are an extra on the libraries page that also carries the user's libraries, so they
// share one budget per page and each album gets a short one; an album still waiting is listed untitled.
var titleBudget, titleTimeout = 30 * time.Second, 10 * time.Second

var capabilities = map[string]any{
	"protocolVersion": 1, "rcloneVersion": fs.VersionTag, "rcloneCommit": revision,
	"rawRecords": true, "pagedInventory": true, "smartAlbums": true, "nestedAlbums": true, "originals": true, "livePhotos": true, "rawAlternatives": true, "renderedEdits": true,
	"lookup": true, "counts": true, "people": true, "sharedLibraries": true, "sharedAlbums": false, "sharedCollections": true, "adjustmentRendering": false, "editedLivePhotoPairing": true, "smsTwoFactor": true, "cloudWrites": false,
	"fingerprintAlgorithm": "sha256-descriptor-v1",
}

type envelope struct {
	Version  int          `json:"version"`
	State    string       `json:"state"`
	AppleID  string       `json:"appleId"`
	Upstream *api.Session `json:"upstream"`
}
type library struct {
	Area   string            `json:"area"`
	ZoneID map[string]string `json:"zoneID"`
}
type request struct {
	Action              string          `json:"action,omitempty"`
	AppleID             string          `json:"appleId,omitempty"`
	Password            string          `json:"password,omitempty"`
	Code                string          `json:"code,omitempty"`
	PhoneID             int             `json:"phoneId,omitempty"`
	Mode                string          `json:"mode,omitempty"`
	Session             json.RawMessage `json:"session,omitempty"`
	Kind                string          `json:"kind,omitempty"`
	Library             *library        `json:"library,omitempty"`
	AlbumID             string          `json:"albumId,omitempty"`
	SmartAlbum          string          `json:"smartAlbum,omitempty"`
	Cursor              string          `json:"cursor,omitempty"`
	Limit               int             `json:"limit,omitempty"`
	RecordID            string          `json:"recordId,omitempty"`
	ResourceKey         string          `json:"resourceKey,omitempty"`
	ExpectedFingerprint string          `json:"expectedFingerprint,omitempty"`
	RecordIDs           []string        `json:"recordIds,omitempty"`
	// FL-1956: with kind libraries, also list the SharedCollection zones (iOS 27 Shared Albums). Opt-in, so a
	// server from before them never mistakes one for a library.
	Collections bool `json:"collections,omitempty"`
}
type cursor struct {
	Scope  string `json:"s"`
	Marker string `json:"m,omitempty"`
	Rank   int    `json:"r,omitempty"`
	Phase  int    `json:"p,omitempty"`
	Token  string `json:"t,omitempty"`
}
type fault struct {
	status int
	code   string
	// A fixed tag naming where the request failed, for the diagnostic line only; never sent to the caller.
	why string
	// Optional sanitized retry delay (in seconds, clamped to 1..3600) for rate_limited responses.
	retryAfter int
}

func clampRetryAfter(seconds int) int {
	if seconds <= 0 {
		return 0
	}
	return min(max(seconds, minRetryAfterSeconds), maxRetryAfterSeconds)
}

func parseRetryAfter(header string, now time.Time) int {
	header = strings.TrimSpace(header)
	if header == "" {
		return 0
	}
	if secs, err := strconv.Atoi(header); err == nil {
		return clampRetryAfter(secs)
	}
	if at, err := http.ParseTime(header); err == nil {
		diff := int(math.Ceil(at.Sub(now).Seconds()))
		return clampRetryAfter(diff)
	}
	return 0
}

func (e fault) Error() string { return e.code }
func bad() error              { return fault{status: 400, code: "invalid_request"} }
func upstream() error         { return fault{status: 502, code: "upstream_error"} }

// because names the place an upstream failure happened, from a fixed set of tags.
func because(why string) error { return fault{status: 502, code: "upstream_error", why: why} }

// unavailable is Apple answering that this one resource cannot be had: the record is gone, or it carries
// no such file. The caller settles that item; the account and the bridge are fine.
func unavailable(why string) error {
	return fault{status: 404, code: "resource_unavailable", why: why}
}

// Diagnostics go to stderr, which the server logs: one line per failed request with the route, the
// answer and a fixed tag. Never a URL, an identifier, a session value or anything Apple sent.
var diagnostics io.Writer = os.Stderr

func diagnose(route string, f fault) {
	fmt.Fprintf(diagnostics, "icloud-bridge %s status=%d code=%s why=%s\n", route, f.status, f.code, f.why)
}

type bridgeStats struct {
	activeDownloads    atomic.Int64
	completedDownloads atomic.Int64
	abortedDownloads   atomic.Int64
	bytesStreamed      atomic.Int64
	urlRefreshes       atomic.Int64
	urlCacheHits       atomic.Int64
	urlCacheMisses     atomic.Int64
	upstreamReopens    atomic.Int64
	rateLimits         atomic.Int64
}

type cachedDownloadURL struct {
	key       string
	target    string
	fp        string
	size      int64
	expiresAt time.Time
}

type downloadURLCache struct {
	mu      sync.Mutex
	entries map[string]*list.Element
	order   *list.List
	maxSize int
}

func newDownloadURLCache(maxSize int) *downloadURLCache {
	return &downloadURLCache{
		entries: make(map[string]*list.Element, min(maxSize, 256)),
		order:   list.New(),
		maxSize: maxSize,
	}
}

func (c *downloadURLCache) get(key string, now time.Time) (cachedDownloadURL, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	elem, ok := c.entries[key]
	if !ok {
		return cachedDownloadURL{}, false
	}
	entry := elem.Value.(cachedDownloadURL)
	if now.After(entry.expiresAt) {
		c.order.Remove(elem)
		delete(c.entries, key)
		return cachedDownloadURL{}, false
	}
	c.order.MoveToFront(elem)
	return entry, true
}

func (c *downloadURLCache) put(entry cachedDownloadURL) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if elem, ok := c.entries[entry.key]; ok {
		elem.Value = entry
		c.order.MoveToFront(elem)
		return
	}
	elem := c.order.PushFront(entry)
	c.entries[entry.key] = elem
	for len(c.entries) > c.maxSize {
		oldest := c.order.Back()
		if oldest == nil {
			break
		}
		evicted := oldest.Value.(cachedDownloadURL)
		c.order.Remove(oldest)
		delete(c.entries, evicted.key)
	}
}

func (c *downloadURLCache) delete(key string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if elem, ok := c.entries[key]; ok {
		c.order.Remove(elem)
		delete(c.entries, key)
	}
}

func downloadURLCacheKey(appleID string, lib *library, recordID, resourceKey string) string {
	zoneRaw, _ := json.Marshal(lib.ZoneID)
	h := sha256.New()
	_, _ = h.Write([]byte(strings.ToLower(strings.TrimSpace(appleID))))
	_, _ = h.Write([]byte{0})
	_, _ = h.Write([]byte(lib.Area))
	_, _ = h.Write([]byte{0})
	_, _ = h.Write(zoneRaw)
	_, _ = h.Write([]byte{0})
	_, _ = h.Write([]byte(recordID))
	_, _ = h.Write([]byte{0})
	_, _ = h.Write([]byte(resourceKey))
	return hex.EncodeToString(h.Sum(nil))
}

type smsPhoneOption struct {
	ID           int    `json:"id"`
	MaskedNumber string `json:"maskedNumber"`
	Mode         string `json:"mode"`
}

func maskPhoneNumber(p api.TrustedPhoneNumber) string {
	if s := strings.TrimSpace(p.ObfuscatedNumber); s != "" {
		return s
	}
	digits := make([]rune, 0, len(p.NumberWithDialCode))
	for _, r := range p.NumberWithDialCode {
		if r >= '0' && r <= '9' {
			digits = append(digits, r)
		}
	}
	if len(digits) >= 2 {
		return "••• " + string(digits[len(digits)-2:])
	}
	return "•••"
}

func normalizeSMSMode(mode string) string {
	if mode == "voice" {
		return "voice"
	}
	return "sms"
}

type bridge struct {
	token         [32]byte
	http          *http.Client
	authTransport http.RoundTripper
	mu            sync.Mutex
	// Credential attempts per account key (a hash of the Apple ID), and every auth action process-wide.
	attempts  map[string][]time.Time
	global    []time.Time
	now       func() time.Time
	startedAt time.Time
	stats     bridgeStats
	urlCache  *downloadURLCache
}

func newBridge(token []byte) *bridge {
	return &bridge{
		token:     sha256.Sum256(token),
		http:      safeClient(),
		attempts:  map[string][]time.Time{},
		now:       time.Now,
		startedAt: time.Now(),
		urlCache:  newDownloadURLCache(urlCacheMaxEntries),
	}
}
func (b *bridge) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if r.URL.Path == "/health" && r.Method == http.MethodGet {
		writeJSON(w, map[string]any{"version": 1, "ready": true, "rcloneCommit": revision})
		return
	}
	presented := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	sum := sha256.Sum256([]byte(presented))
	if !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") || subtle.ConstantTimeCompare(sum[:], b.token[:]) != 1 {
		writeError(w, fault{status: 401, code: "unauthorized"})
		return
	}
	if r.URL.RawQuery != "" {
		writeError(w, bad())
		return
	}
	if r.URL.Path == "/v1/capabilities" && r.Method == http.MethodGet {
		writeJSON(w, map[string]any{"version": 1, "capabilities": capabilities})
		return
	}
	if r.URL.Path == "/v1/stats" && r.Method == http.MethodGet {
		uptime := int64(0)
		if !b.startedAt.IsZero() {
			if elapsed := b.now().Sub(b.startedAt); elapsed > 0 {
				uptime = int64(elapsed / time.Second)
			}
		}
		writeJSON(w, map[string]any{
			"version": 1,
			"stats": map[string]int64{
				"activeDownloads":    b.stats.activeDownloads.Load(),
				"completedDownloads": b.stats.completedDownloads.Load(),
				"abortedDownloads":   b.stats.abortedDownloads.Load(),
				"bytesStreamed":      b.stats.bytesStreamed.Load(),
				"urlRefreshes":       b.stats.urlRefreshes.Load(),
				"urlCacheHits":       b.stats.urlCacheHits.Load(),
				"urlCacheMisses":     b.stats.urlCacheMisses.Load(),
				"upstreamReopens":    b.stats.upstreamReopens.Load(),
				"rateLimits":         b.stats.rateLimits.Load(),
				"uptimeSeconds":      uptime,
			},
		})
		return
	}
	if r.Method != http.MethodPost {
		writeError(w, bad())
		return
	}
	if r.URL.Path != "/v1/download" {
		ctx, cancel := context.WithTimeout(r.Context(), 30*time.Minute)
		defer cancel()
		r = r.WithContext(ctx)
	}
	var q request
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBody))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&q); err != nil {
		writeError(w, bad())
		return
	}
	if dec.Decode(&struct{}{}) != io.EOF {
		writeError(w, bad())
		return
	}
	var err error
	switch r.URL.Path {
	case "/v1/auth":
		err = b.auth(w, r, &q)
	case "/v1/inventory":
		err = b.inventory(w, r, &q)
	case "/v1/download":
		err = b.download(w, r, &q)
	default:
		err = bad()
	}
	if err != nil {
		var f fault
		if !errors.As(err, &f) {
			f = fault{status: 502, code: "upstream_error", why: "unclassified"}
		}
		if f.code == "rate_limited" {
			b.stats.rateLimits.Add(1)
		}
		// A refused request is the caller's bug, not an event worth a line per attempt.
		if f.status >= 404 {
			diagnose(r.URL.Path, f)
		}
		writeError(w, err)
	}
}
func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}
func writeError(w http.ResponseWriter, err error) {
	f := fault{status: 502, code: "upstream_error"}
	var typed fault
	if errors.As(err, &typed) {
		f = typed
	}
	messages := map[string]string{"invalid_request": "Invalid bridge request.", "unauthorized": "Authentication required.", "reauthentication_required": "Apple authentication must be renewed.", "device_approval_required": "Approve access on a trusted Apple device.", "resource_changed": "The source resource changed; refresh inventory.", "rate_limited": "The request was throttled; retry later.", "account_locked": "Apple has locked this account.", "resource_unavailable": "The source no longer has this resource.", "invalid_change_token": "The change cursor expired; refresh inventory.", "range_not_satisfiable": "The requested byte range is outside the resource.", "upstream_error": "The Apple request could not be completed.", "unsupported": "This operation is unsupported."}
	payload := map[string]any{"code": f.code, "message": messages[f.code]}
	if f.code == "rate_limited" && f.retryAfter > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(f.retryAfter))
		payload["retryAfterSeconds"] = f.retryAfter
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(f.status)
	_ = json.NewEncoder(w).Encode(map[string]any{"version": 1, "error": payload})
}
func restore(raw json.RawMessage) (*envelope, error) {
	e := &envelope{Upstream: api.NewSession()}
	if len(raw) == 0 || json.Unmarshal(raw, e) != nil || e.Version != 1 || e.Upstream == nil || len(e.AppleID) > 320 || e.AppleID == "" {
		return nil, bad()
	}
	// Sessions saved by older bridges carry a random client ID that Apple rejects on any idmsa call.
	e.Upstream.ClientID = appleClientID
	// Cookies the upstream has expired by date are never replayed from a stored session.
	pruneCookies(e.Upstream, time.Now())
	return e, nil
}
func accountKey(appleID string) string {
	sum := sha256.Sum256([]byte(strings.ToLower(strings.TrimSpace(appleID))))
	return hex.EncodeToString(sum[:])
}
func recentAttempts(times []time.Time, cutoff time.Time) []time.Time {
	keep := times[:0]
	for _, t := range times {
		if t.After(cutoff) {
			keep = append(keep, t)
		}
	}
	return keep
}

// allowAuth admits one authentication action. Credential actions are throttled per account, so one
// account's login retries never deny another account's scheduled session validation; every action
// also counts against a process-wide ceiling.
func (b *bridge) allowAuth(account string, credential bool) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	now := b.now()
	cutoff := now.Add(-authWindow)
	b.global = recentAttempts(b.global, cutoff)
	for key, times := range b.attempts {
		if times = recentAttempts(times, cutoff); len(times) == 0 {
			delete(b.attempts, key)
		} else {
			b.attempts[key] = times
		}
	}
	if len(b.global) >= authGlobalLimit {
		return false
	}
	if credential {
		if len(b.attempts[account]) >= authAccountLimit {
			return false
		}
		b.attempts[account] = append(b.attempts[account], now)
	}
	b.global = append(b.global, now)
	return true
}

// sessionClient is the HTTP client rclone made for this one session. rclone keeps it private, so it is read by
// reflection; go.mod pins the version and TestSignInSendsARefusedFirstInitOnceMore fails if the fields move.
func sessionClient(s *api.Session) *http.Client {
	return (*http.Client)(reflect.ValueOf(s).Elem().FieldByName("srv").Elem().FieldByName("c").UnsafePointer())
}

// appleLocked is the code Apple's signin/complete sends for an account it has locked, usually with a 403, which
// rclone reports as a wrong password.
const appleLocked = "-20209"

// signInAnswers keeps what rclone drops of Apple's sign-in answers: the headers of a refused signin/init, and that
// the account is locked. Once resuming it answers the two steps before signin/init locally, so that rclone's
// second SignIn goes straight to it.
type signInAnswers struct {
	base            http.RoundTripper
	scnt, sessionID string
	resuming        bool
	locked          bool
}

func (t *signInAnswers) RoundTrip(r *http.Request) (*http.Response, error) {
	if t.resuming && (strings.HasSuffix(r.URL.Path, "/authorize/signin") || strings.HasSuffix(r.URL.Path, "/federate")) {
		if r.Body != nil {
			_ = r.Body.Close()
		}
		return &http.Response{StatusCode: http.StatusOK, Status: "200 OK", Header: http.Header{}, Body: http.NoBody, Request: r}, nil
	}
	resp, err := t.base.RoundTrip(r)
	if err == nil && resp.StatusCode == http.StatusBadRequest && strings.HasSuffix(r.URL.Path, "/signin/init") {
		t.scnt, t.sessionID = resp.Header.Get("scnt"), resp.Header.Get("X-Apple-ID-Session-Id")
	}
	if err == nil && strings.HasSuffix(r.URL.Path, "/signin/complete") {
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, maxBody))
		_ = resp.Body.Close()
		if readErr != nil {
			return nil, readErr
		}
		resp.Body = io.NopCloser(bytes.NewReader(body))
		var answer struct {
			ServiceErrors []struct {
				Code string `json:"code"`
			} `json:"serviceErrors"`
		}
		if json.Unmarshal(body, &answer) == nil {
			for _, e := range answer.ServiceErrors {
				t.locked = t.locked || e.Code == appleLocked
			}
		}
	}
	return resp, err
}

// signIn is rclone's SignIn, with signin/init sent once more when Apple refuses the first with -900007. A browser
// gets the same refusal and does the same: a new SRP key, and the scnt and session id that came with the refusal.
func signIn(ctx context.Context, s *api.Session, appleID, password string) error {
	client := sessionClient(s)
	answers := &signInAnswers{base: client.Transport}
	client.Transport = answers
	defer func() { client.Transport = answers.base }()
	err := s.SignIn(ctx, appleID, password)
	if signInStage(err) == "signin_init_900007" {
		if answers.scnt != "" {
			s.Scnt = answers.scnt
		}
		if answers.sessionID != "" {
			s.SessionID = answers.sessionID
		}
		answers.resuming = true
		err = s.SignIn(ctx, appleID, password)
	}
	if answers.locked {
		return fault{status: 403, code: "account_locked", why: "account_locked"}
	}
	return err
}

// signInStage names the step a sign-in failed at, from a fixed set of tags.
func signInStage(err error) string {
	if err == nil {
		return ""
	}
	var f fault
	if errors.As(err, &f) {
		return f.why
	}
	text := err.Error()
	switch {
	case strings.HasPrefix(text, "authStart:"):
		return "authorize"
	case strings.HasPrefix(text, "authFederate:"):
		return "federate"
	case strings.HasPrefix(text, "authSRPInit: HTTP error 400 ") && strings.Contains(text, "-900007"):
		return "signin_init_900007"
	case strings.HasPrefix(text, "authSRPInit:"):
		return "signin_init"
	case strings.HasPrefix(text, "authSRPComplete:"):
		return "signin_complete"
	}
	return "signin"
}
func (b *bridge) auth(w http.ResponseWriter, r *http.Request, q *request) error {
	var e *envelope
	var err error
	login := q.Action == "login"
	if login {
		if q.AppleID == "" || len(q.AppleID) > 320 || q.Password == "" || len(q.Password) > 4096 || len(q.Session) > 0 || q.Code != "" || q.PhoneID != 0 || q.Mode != "" {
			return bad()
		}
		e = &envelope{Version: 1, AppleID: strings.ToLower(strings.TrimSpace(q.AppleID)), Upstream: api.NewSession()}
	} else {
		if q.Password != "" || q.AppleID != "" {
			return bad()
		}
		switch q.Action {
		case "two-factor", "sms-options", "sms-request", "sms-verify", "validate", "device-approval":
		default:
			return bad()
		}
		if e, err = restore(q.Session); err != nil {
			return err
		}
	}
	if b.authTransport != nil {
		sessionClient(e.Upstream).Transport = b.authTransport
	}
	// Session validation is routine (every connected account, every sync); only credential actions
	// are throttled per account.
	if !b.allowAuth(accountKey(e.AppleID), q.Action != "validate") {
		return fault{status: 429, code: "rate_limited"}
	}
	ctx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
	defer cancel()
	var phoneNumbers []smsPhoneOption
	if login {
		e.Upstream.ClientID = appleClientID
		err = signIn(ctx, e.Upstream, e.AppleID, q.Password)
		q.Password = ""
		if err != nil {
			// The caller is told to sign in again whatever happened; this line says what did.
			diagnose(r.URL.Path, fault{status: 200, code: "sign_in_failed", why: signInStage(err)})
		}
		if err == nil && e.Upstream.Requires2FA() {
			e.State = "awaiting-2fa"
			if e.Upstream.RequestPushNotification(ctx) != nil {
				return upstream()
			}
		} else if err == nil {
			err = e.Upstream.AuthWithToken(ctx)
			if err == nil {
				err = b.connectedState(ctx, e)
			}
		}
	} else {
		switch q.Action {
		case "two-factor":
			if e.State != "awaiting-2fa" || len(q.Code) != 6 || strings.Trim(q.Code, "0123456789") != "" || q.PhoneID != 0 || q.Mode != "" {
				return bad()
			}
			err = e.Upstream.Validate2FACode(ctx, q.Code)
			q.Code = ""
			if err != nil {
				if isUpstreamAuthRateLimit(err) {
					return fault{status: 429, code: "rate_limited"}
				}
				if isTwoFactorCodeRejected(err) {
					e.State = "awaiting-2fa"
					err = nil
				} else if isTransientTwoFactorError(err) {
					return upstream()
				}
			} else {
				err = e.Upstream.ValidateSession(ctx)
				if err == nil {
					err = b.connectedState(ctx, e)
				}
			}
		case "sms-options":
			if e.State != "awaiting-2fa" || q.Code != "" || q.PhoneID != 0 || q.Mode != "" {
				return bad()
			}
			state, stateErr := e.Upstream.GetAuthState(ctx)
			if stateErr != nil {
				return upstream()
			}
			phoneNumbers = make([]smsPhoneOption, 0, min(len(state.TrustedPhoneNumbers), 16))
			for _, phone := range state.TrustedPhoneNumbers {
				if phone.ID <= 0 {
					continue
				}
				phoneNumbers = append(phoneNumbers, smsPhoneOption{
					ID:           phone.ID,
					MaskedNumber: maskPhoneNumber(phone),
					Mode:         normalizeSMSMode(phone.PushMode),
				})
				if len(phoneNumbers) >= 16 {
					break
				}
			}
		case "sms-request":
			if e.State != "awaiting-2fa" || q.Code != "" || q.PhoneID <= 0 || (q.Mode != "" && q.Mode != "sms" && q.Mode != "voice") {
				return bad()
			}
			if e.Upstream.RequestSMSCode(ctx, q.PhoneID, normalizeSMSMode(q.Mode)) != nil {
				return upstream()
			}
		case "sms-verify":
			if e.State != "awaiting-2fa" || q.PhoneID <= 0 || len(q.Code) != 6 || strings.Trim(q.Code, "0123456789") != "" || (q.Mode != "" && q.Mode != "sms" && q.Mode != "voice") {
				return bad()
			}
			err = e.Upstream.ValidateSMSCode(ctx, q.Code, q.PhoneID, normalizeSMSMode(q.Mode))
			q.Code = ""
			if err != nil {
				if isUpstreamAuthRateLimit(err) {
					return fault{status: 429, code: "rate_limited"}
				}
				if isTwoFactorCodeRejected(err) {
					e.State = "awaiting-2fa"
					err = nil
				} else if isTransientTwoFactorError(err) {
					return upstream()
				}
			} else {
				err = e.Upstream.ValidateSession(ctx)
				if err == nil {
					err = b.connectedState(ctx, e)
				}
			}
		case "validate":
			if q.Code != "" || q.PhoneID != 0 || q.Mode != "" {
				return bad()
			}
			err = e.Upstream.ValidateSession(ctx)
			if err == nil {
				err = b.connectedState(ctx, e)
			}
		case "device-approval":
			if q.Code != "" || q.PhoneID != 0 || q.Mode != "" || (e.State != "awaiting-device-approval" && e.State != "connected") {
				return bad()
			}
			err = b.approval(ctx, e)
		default:
			return bad()
		}
	}
	if err != nil {
		var f fault
		e.State = "reauthentication-required"
		if errors.As(err, &f) {
			switch f.code {
			case "rate_limited", "account_locked":
				return f
			case "upstream_error":
				// Apple did not answer the approval check: the session stays as it was, waiting for approval.
				if q.Action == "device-approval" {
					return f
				}
			case "device_approval_required":
				e.State = "awaiting-device-approval"
			}
		}
	}
	resp := map[string]any{"version": 1, "state": e.State, "session": e, "capabilities": capabilities}
	if q.Action == "sms-options" {
		resp["phoneNumbers"] = phoneNumbers
	}
	writeJSON(w, resp)
	return nil
}
func isTwoFactorCodeRejected(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	if !strings.HasPrefix(msg, "validate2FACode failed:") && !strings.HasPrefix(msg, "validateSMSCode:") {
		return false
	}
	return strings.Contains(msg, "HTTP error 400 ") || strings.Contains(msg, "HTTP error 409 ")
}

func isUpstreamAuthRateLimit(err error) bool {
	return err != nil && strings.Contains(err.Error(), "HTTP error 429 ")
}

func isTransientTwoFactorError(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	if !strings.HasPrefix(msg, "validate2FACode failed:") && !strings.HasPrefix(msg, "validateSMSCode:") {
		return false
	}
	return !strings.Contains(msg, "HTTP error ") || strings.Contains(msg, "HTTP error 5")
}

func (b *bridge) connectedState(ctx context.Context, e *envelope) error {
	ws := e.Upstream.AccountInfo.Webservices[api.WsPhotos]
	if ws == nil || ws.Status != "active" {
		return upstream()
	}
	if ws.PcsRequired && !hasPCS(e.Upstream) {
		e.State = "awaiting-device-approval"
		return nil
	}
	e.State = "connected"
	return nil
}
func hasPCS(s *api.Session) bool {
	for _, name := range []string{"X-APPLE-WEBAUTH-PCS-Photos", "X-APPLE-WEBAUTH-PCS-Sharing"} {
		found := false
		for _, c := range s.Cookies {
			if c != nil && c.Name == name && c.Value != "" && c.MaxAge >= 0 && (c.Expires.IsZero() || c.Expires.After(time.Now())) {
				found = true
			}
		}
		if !found {
			return false
		}
	}
	return true
}
func (b *bridge) approval(ctx context.Context, e *envelope) error {
	var response struct {
		Status string `json:"status"`
	}
	if err := b.post(ctx, e, "https://setup.icloud.com/setup/ws/1/requestPCS", map[string]any{"appName": "photos", "derivedFromUserAction": true}, &response); err != nil {
		return err
	}
	if response.Status == "success" && hasPCS(e.Upstream) {
		e.State = "connected"
	} else {
		e.State = "awaiting-device-approval"
	}
	return nil
}
func (b *bridge) post(ctx context.Context, e *envelope, target string, body, response any) error {
	if err := validateURL(target); err != nil {
		return bad()
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return bad()
	}
	ctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, target, bytes.NewReader(raw))
	if err != nil {
		return bad()
	}
	for k, v := range e.Upstream.GetHeaders(map[string]string{"Content-Type": "text/plain"}) {
		req.Header.Set(k, v)
	}
	client := *b.http
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	resp, err := client.Do(req)
	if err != nil {
		return upstream()
	}
	defer resp.Body.Close()
	mergeCookies(e.Upstream, resp.Cookies())
	for name, target := range map[string]*string{
		"X-Apple-ID-Account-Country": &e.Upstream.AccountCountry,
		"X-Apple-ID-Session-Id":      &e.Upstream.SessionID,
		"X-Apple-Session-Token":      &e.Upstream.SessionToken,
		"X-Apple-TwoSV-Trust-Token":  &e.Upstream.TrustToken,
		"scnt":                       &e.Upstream.Scnt,
		"X-Apple-Auth-Attributes":    &e.Upstream.AuthAttributes,
	} {
		if value := resp.Header.Get(name); value != "" {
			*target = value
		}
	}
	if resp.StatusCode == 401 || resp.StatusCode == 421 {
		return fault{status: 409, code: "reauthentication_required"}
	}
	if resp.StatusCode == 423 {
		return fault{status: 409, code: "device_approval_required"}
	}
	if resp.StatusCode == http.StatusTooManyRequests {
		retryAfter := parseRetryAfter(resp.Header.Get("Retry-After"), b.now())
		return fault{status: 429, code: "rate_limited", retryAfter: retryAfter}
	}
	raw, err = io.ReadAll(io.LimitReader(resp.Body, maxMetadata+1))
	if err != nil || len(raw) > maxMetadata {
		return upstream()
	}
	var status struct {
		cloudFailure
		Zones []cloudFailure `json:"zones"`
	}
	if json.Unmarshal(raw, &status) != nil {
		return upstream()
	}
	headerRetryAfter := parseRetryAfter(resp.Header.Get("Retry-After"), b.now())
	for _, failure := range append([]cloudFailure{status.cloudFailure}, status.Zones...) {
		if err := failure.err(); err != nil {
			var f fault
			if errors.As(err, &f) && f.code == "rate_limited" && f.retryAfter == 0 && headerRetryAfter > 0 {
				f.retryAfter = headerRetryAfter
				return f
			}
			return err
		}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return upstream()
	}
	if json.Unmarshal(raw, response) != nil {
		return upstream()
	}
	return nil
}

// CloudKit codes are exact protocol fields; never classify upstream reason/message text.
type cloudFailure struct {
	ServerErrorCode string `json:"serverErrorCode"`
	ErrorCode       string `json:"errorCode"`
	RetryAfter      int    `json:"retryAfter"`
}

func (f cloudFailure) err() error {
	for _, code := range []string{f.ServerErrorCode, f.ErrorCode} {
		switch code {
		case "":
			continue
		case "THROTTLED", "TRY_AGAIN_LATER":
			return fault{status: 429, code: "rate_limited", retryAfter: clampRetryAfter(f.RetryAfter)}
		case "CHANGE_TOKEN_EXPIRED":
			return fault{status: 409, code: "invalid_change_token"}
		default:
			return upstream()
		}
	}
	return nil
}

// liveCookie is a cookie worth replaying: not a deletion (empty value or negative max-age) and not
// expired by date, which is how some Apple endpoints invalidate a token.
func liveCookie(c *http.Cookie, now time.Time) bool {
	return c != nil && c.Value != "" && c.MaxAge >= 0 && (c.Expires.IsZero() || c.Expires.After(now))
}
func pruneCookies(s *api.Session, now time.Time) {
	out := s.Cookies[:0]
	for _, c := range s.Cookies {
		if liveCookie(c, now) {
			out = append(out, c)
		}
	}
	s.Cookies = out
}
func mergeCookies(s *api.Session, in []*http.Cookie) {
	now := time.Now()
	for _, c := range in {
		if c == nil {
			continue
		}
		out := s.Cookies[:0]
		for _, old := range s.Cookies {
			if old != nil && old.Name != c.Name {
				out = append(out, old)
			}
		}
		s.Cookies = out
		if liveCookie(c, now) {
			s.Cookies = append(s.Cookies, c)
		}
	}
}
func validLibrary(l *library) bool {
	if l == nil || (l.Area != "private" && l.Area != "shared") || len(l.ZoneID) > 3 {
		return false
	}
	for k, v := range l.ZoneID {
		if (k != "zoneName" && k != "ownerRecordName" && k != "zoneType") || len(v) > 512 {
			return false
		}
	}
	name := l.ZoneID["zoneName"]
	return name == "PrimarySync" || strings.HasPrefix(name, "SharedSync") || isCollection(name)
}

// FL-1956: since iOS 27 a Shared Album is a CloudKit zone of its own in the Photos container, in the private
// database for one this account made and in the shared database for one it joined.
const collectionPrefix = "SharedCollection-"

func isCollection(zoneName string) bool {
	return strings.HasPrefix(zoneName, collectionPrefix) && len(zoneName) > len(collectionPrefix)
}

// stops keeps the sign-in and approval answers, which end the request, and throttling, which ends the page's
// title lookups; every other answer about a shared album is dropped.
func stops(err error) error {
	var f fault
	if errors.As(err, &f) && (f.code == "reauthentication_required" || f.code == "device_approval_required" || f.code == "rate_limited") {
		return err
	}
	return nil
}

// shareTitleOf is the album name a cloudkit.share record carries, or "" for any other shape.
func shareTitleOf(records []json.RawMessage) string {
	for _, raw := range records {
		var record struct {
			RecordType string `json:"recordType"`
			Fields     map[string]struct {
				Value any `json:"value"`
			} `json:"fields"`
		}
		if json.Unmarshal(raw, &record) != nil || record.RecordType != "cloudkit.share" {
			continue
		}
		if title, ok := record.Fields["cloudkit.title"].Value.(string); ok {
			if title = strings.TrimSpace(title); title != "" && len(title) <= 512 {
				return title
			}
		}
	}
	return ""
}

// shareTitle is a shared album's name from its zone's cloudkit.share record: first by the zone-wide share's
// fixed record name, then from the zone's change feed asked for share records only. Any answer this bridge
// does not recognise leaves the title empty; only sign-in, approval and throttling answers are returned.
func (b *bridge) shareTitle(ctx context.Context, e *envelope, area string, zoneID json.RawMessage) (string, error) {
	var found struct {
		Records []json.RawMessage `json:"records"`
	}
	lookup := map[string]any{"zoneID": zoneID, "records": []any{map[string]string{"recordName": "cloudkit.zoneshare"}}, "desiredKeys": []string{"cloudkit.title"}}
	if err := stops(b.cloud(ctx, e, area, "records/lookup", lookup, &found)); err != nil {
		return "", err
	}
	if title := shareTitleOf(found.Records); title != "" {
		return title, nil
	}
	var changed struct {
		Zones []struct {
			Records []json.RawMessage `json:"records"`
		} `json:"zones"`
	}
	zone := map[string]any{"zoneID": zoneID, "desiredRecordTypes": []string{"cloudkit.share"}, "desiredKeys": []string{"cloudkit.title"}}
	if err := stops(b.cloud(ctx, e, area, "changes/zone", map[string]any{"zones": []any{zone}, "resultsLimit": 200}, &changed)); err != nil {
		return "", err
	}
	for _, z := range changed.Zones {
		if title := shareTitleOf(z.Records); title != "" {
			return title, nil
		}
	}
	return "", nil
}
func endpoint(e *envelope, area, path string) (string, error) {
	ws := e.Upstream.AccountInfo.Webservices[api.WsPhotos]
	if ws == nil || ws.Status != "active" {
		return "", fault{status: 409, code: "reauthentication_required"}
	}
	root, err := url.Parse(ws.URL)
	if err != nil || root.RawQuery != "" || root.Fragment != "" || (root.Path != "" && root.Path != "/") || validateURL(ws.URL) != nil {
		return "", bad()
	}
	return strings.TrimRight(ws.URL, "/") + "/database/1/com.apple.photos.cloud/production/" + area + "/" + path + "?remapEnums=true&getCurrentSyncToken=true", nil
}
func (b *bridge) cloud(ctx context.Context, e *envelope, area, path string, body, out any) error {
	target, err := endpoint(e, area, path)
	if err != nil {
		return err
	}
	return b.post(ctx, e, target, body, out)
}

// iCloud's Media Types smart albums an assets inventory may list, as icloud.com names them in its
// CPLAssetAndMasterInSmartAlbumByAssetDate query. DEPTH is Portrait and EXPOSURE is Long Exposure.
var smartAlbums = map[string]bool{"TIMELAPSE": true, "SLOMO": true, "PANORAMA": true, "SCREENSHOT": true, "DEPTH": true, "EXPOSURE": true}

func scope(q *request) string {
	// Collections is left out: a listing begun before the server asked for shared albums carries on.
	parts := []any{q.Kind, q.Library, q.AlbumID, q.Limit}
	// Appended only when set, so cursors issued before smart albums existed stay valid.
	if q.SmartAlbum != "" {
		parts = append(parts, q.SmartAlbum)
	}
	raw, _ := json.Marshal(parts)
	hash := sha256.Sum256(raw)
	return hex.EncodeToString(hash[:])
}
func decodeCursor(q *request) (cursor, error) {
	c := cursor{Scope: scope(q)}
	if q.Cursor == "" {
		return c, nil
	}
	raw, err := base64.RawURLEncoding.DecodeString(q.Cursor)
	if err != nil || len(raw) > 16384 || json.Unmarshal(raw, &c) != nil || c.Scope != scope(q) || c.Rank < 0 || c.Rank > 1_000_000_000 || c.Phase < 0 || c.Phase > 2 {
		return c, bad()
	}
	return c, nil
}
func encodeCursor(c cursor) string {
	raw, _ := json.Marshal(c)
	return base64.RawURLEncoding.EncodeToString(raw)
}
func field(name, typ string, value any) map[string]any {
	return map[string]any{"fieldName": name, "comparator": "EQUALS", "fieldValue": map[string]any{"type": typ, "value": value}}
}

// FL-1955: the count indexes a counts inventory asks for, in this order. Fixed here: a caller never names one.
var countIndexes = []string{
	"CPLAssetByAssetDateWithoutHiddenOrDeleted", // every photo and video not hidden or deleted
	"CPLAssetInSmartAlbumByAssetDate:Video",     // the videos among them
	"CPLAssetHiddenByAssetDate",                 // hidden photos and videos
}

func (b *bridge) inventory(w http.ResponseWriter, r *http.Request, q *request) error {
	e, err := restore(q.Session)
	if err != nil {
		return err
	}
	if e.State != "connected" {
		return fault{status: 409, code: "reauthentication_required"}
	}
	if q.Limit == 0 {
		q.Limit = 100
	}
	if q.Limit < 1 || q.Limit > 100 {
		return bad()
	}
	if q.Kind != "libraries" && !validLibrary(q.Library) {
		return bad()
	}
	if q.Kind != "lookup" && len(q.RecordIDs) > 0 {
		return bad()
	}
	if q.Collections && q.Kind != "libraries" {
		return bad()
	}
	// A shared album has no folders, albums, people, or Media Types of its own: only its photos and their changes.
	if q.Library != nil && isCollection(q.Library.ZoneID["zoneName"]) && (q.Kind == "albums" || q.Kind == "memberships" || q.Kind == "people" || q.SmartAlbum != "") {
		return bad()
	}
	if len(q.AlbumID) > 512 || (q.SmartAlbum != "" && (q.Kind != "assets" || !smartAlbums[q.SmartAlbum])) {
		return bad()
	}
	c, err := decodeCursor(q)
	if err != nil {
		return err
	}
	records := []json.RawMessage{}
	complete := false
	next := ""
	changeCursor := ""
	var totals map[string]int64
	switch q.Kind {
	case "libraries":
		if q.Library != nil || q.AlbumID != "" || c.Phase > 1 {
			return bad()
		}
		area := []string{"private", "shared"}[c.Phase]
		var out struct {
			Zones              []json.RawMessage `json:"zones"`
			SyncToken          string            `json:"syncToken"`
			MoreComing         bool              `json:"moreComing"`
			ContinuationMarker string            `json:"continuationMarker"`
		}
		body := map[string]any{}
		if c.Token != "" {
			body["syncToken"] = c.Token
		}
		if c.Marker != "" {
			body["continuationMarker"] = c.Marker
		}
		if err = b.cloud(r.Context(), e, area, "changes/database", body, &out); err != nil {
			return err
		}
		titles, cancelTitles := context.WithTimeout(r.Context(), titleBudget)
		defer cancelTitles()
		throttled := false
		for _, raw := range out.Zones {
			var zone map[string]json.RawMessage
			if json.Unmarshal(raw, &zone) != nil {
				return upstream()
			}
			var id map[string]string
			_ = json.Unmarshal(zone["zoneID"], &id)
			name := id["zoneName"]
			collection := q.Collections && isCollection(name)
			if name != "PrimarySync" && !strings.HasPrefix(name, "SharedSync") && !collection {
				continue
			}
			if collection {
				// FL-1956: marked with a plain boolean (no new kind) and named from its share when Apple says.
				// Throttling or a spent budget leaves the rest untitled: never a reason to fail the user's libraries.
				title := ""
				if !throttled && titles.Err() == nil {
					call, cancel := context.WithTimeout(titles, titleTimeout)
					named, failure := b.shareTitle(call, e, area, zone["zoneID"])
					cancel()
					var f fault
					if errors.As(failure, &f) && f.code == "rate_limited" {
						throttled = true
					} else if failure != nil {
						return failure
					}
					title = named
				}
				zone["collection"] = json.RawMessage("true")
				if title != "" {
					zone["title"], _ = json.Marshal(title)
				}
			}
			zone["area"], _ = json.Marshal(area)
			row, _ := json.Marshal(zone)
			records = append(records, row)
		}
		if out.MoreComing || out.ContinuationMarker != "" {
			if out.SyncToken == c.Token && out.ContinuationMarker == c.Marker {
				return upstream()
			}
			c.Token = out.SyncToken
			c.Marker = out.ContinuationMarker
		} else {
			c.Phase++
			c.Token = ""
			c.Marker = ""
		}
		complete = c.Phase == 2
		if !complete {
			next = encodeCursor(c)
		}
	case "albums", "assets", "memberships":
		body := map[string]any{"zoneID": q.Library.ZoneID, "resultsLimit": q.Limit}
		query := map[string]any{}
		if q.Kind == "albums" {
			query["recordType"] = "CPLAlbumByPositionLive"
			// FL-1951: unfiltered, the query returns only the library root's children; a folder's
			// children need its recordName as parentId, one level at a time.
			if q.AlbumID != "" {
				query["filterBy"] = []map[string]any{field("parentId", "STRING", q.AlbumID)}
			}
			if c.Marker != "" {
				body["continuationMarker"] = c.Marker
			}
		} else {
			typ := "CPLAssetAndMasterByAssetDateWithoutHiddenOrDeleted"
			if c.Phase == 1 {
				typ = "CPLAssetAndMasterHiddenByAssetDate"
			}
			if c.Phase > 1 {
				return bad()
			}
			filters := []map[string]any{field("startRank", "INT64", c.Rank), field("direction", "STRING", "ASCENDING")}
			if q.Kind == "memberships" {
				if q.AlbumID == "" || c.Phase != 0 {
					return bad()
				}
				typ = "CPLContainerRelationLiveByAssetDate"
				filters = append(filters, field("parentId", "STRING", q.AlbumID))
			}
			if q.SmartAlbum != "" {
				if c.Phase != 0 {
					return bad()
				}
				typ = "CPLAssetAndMasterInSmartAlbumByAssetDate"
				filters = append(filters, field("smartAlbum", "STRING", q.SmartAlbum))
			}
			query["recordType"] = typ
			query["filterBy"] = filters
			body["resultsLimit"] = 2 * q.Limit
		}
		body["query"] = query
		var out struct {
			Records            []json.RawMessage `json:"records"`
			ContinuationMarker string            `json:"continuationMarker"`
			SyncToken          string            `json:"syncToken"`
		}
		if err = b.cloud(r.Context(), e, q.Library.Area, "records/query", body, &out); err != nil {
			return err
		}
		records = out.Records
		if q.Kind == "assets" && q.SmartAlbum == "" && out.SyncToken != "" {
			// endpoint() requests getCurrentSyncToken=true; exposing this as a changes cursor lets the
			// server seed changes:<library> at the start of a first sync instead of replaying the whole zone.
			changeCursor = encodeCursor(cursor{
				Scope: scope(&request{Kind: "changes", Library: q.Library, Limit: q.Limit}),
				Token: out.SyncToken,
			})
		}
		if q.Kind == "albums" {
			complete = out.ContinuationMarker == ""
			if !complete && out.ContinuationMarker == c.Marker {
				return upstream()
			}
			c.Marker = out.ContinuationMarker
		} else {
			// As the reference client: a page without asset records ends the phase, and the rank advances
			// by the assets actually returned. A short page does not end it, since CloudKit counts both
			// record types against the limit and an asset's master may be absent.
			assets := 0
			for _, raw := range records {
				var record struct {
					RecordType string `json:"recordType"`
				}
				if json.Unmarshal(raw, &record) == nil && record.RecordType == "CPLAsset" {
					assets++
				}
			}
			complete = assets == 0
			c.Rank += assets
			if complete && q.Kind == "assets" && q.SmartAlbum == "" && c.Phase == 0 {
				c.Phase = 1
				c.Rank = 0
				complete = false
			}
		}
		if !complete {
			next = encodeCursor(c)
		}
	case "people":
		if q.AlbumID != "" || q.SmartAlbum != "" || c.Phase > 1 {
			return bad()
		}
		recordType := "CPLPerson"
		if c.Phase == 1 {
			recordType = "CPLFaceCrop"
		}
		body := map[string]any{
			"zoneID":       q.Library.ZoneID,
			"resultsLimit": q.Limit,
			"query":        map[string]any{"recordType": recordType},
		}
		if c.Marker != "" {
			body["continuationMarker"] = c.Marker
		}
		var out struct {
			Records            []json.RawMessage `json:"records"`
			ContinuationMarker string            `json:"continuationMarker"`
		}
		if err = b.cloud(r.Context(), e, q.Library.Area, "records/query", body, &out); err != nil {
			return err
		}
		records = out.Records
		if out.ContinuationMarker != "" {
			if out.ContinuationMarker == c.Marker {
				return upstream()
			}
			c.Marker = out.ContinuationMarker
		} else {
			c.Phase++
			c.Marker = ""
		}
		complete = c.Phase > 1
		if !complete {
			next = encodeCursor(c)
		}
	case "counts":
		// FL-1955: the library's totals from Apple's count indexes, so a sync can show progress against them.
		if q.Cursor != "" || q.AlbumID != "" || q.SmartAlbum != "" {
			return bad()
		}
		batch := make([]any, 0, len(countIndexes))
		for _, index := range countIndexes {
			batch = append(batch, map[string]any{
				"resultsLimit": 1, "zoneWide": true, "zoneID": q.Library.ZoneID,
				"query": map[string]any{
					"recordType": "HyperionIndexCountLookup",
					"filterBy": map[string]any{"fieldName": "indexCountID", "comparator": "IN",
						"fieldValue": map[string]any{"type": "STRING_LIST", "value": []string{index}}},
				},
			})
		}
		var out struct {
			Batch []*struct {
				ServerErrorCode string `json:"serverErrorCode"`
				RetryAfter      int    `json:"retryAfter"`
				Records         *[]struct {
					Fields struct {
						ItemCount *struct {
							Value *int64 `json:"value"`
						} `json:"itemCount"`
					} `json:"fields"`
				} `json:"records"`
			} `json:"batch"`
		}
		if err = b.cloud(r.Context(), e, q.Library.Area, "internal/records/query/batch", map[string]any{"batch": batch}, &out); err != nil {
			return err
		}
		if len(out.Batch) != len(countIndexes) {
			return upstream()
		}
		// Apple's retryable codes back the account off, whichever index they came on.
		for _, answer := range out.Batch {
			if answer != nil {
				switch answer.ServerErrorCode {
				case "THROTTLED", "TRY_AGAIN_LATER", "ZONE_BUSY", "SERVICE_UNAVAILABLE":
					return fault{status: 429, code: "rate_limited", retryAfter: clampRetryAfter(answer.RetryAfter)}
				}
			}
		}
		n := make([]int64, len(countIndexes))
		for i, answer := range out.Batch {
			if answer == nil || answer.ServerErrorCode != "" || answer.Records == nil {
				return upstream()
			}
			records := *answer.Records
			// As rclone reads it: an index that was never filled (no hidden items, no videos) has no record, and is 0.
			if len(records) == 0 {
				continue
			}
			if len(records) != 1 || records[0].Fields.ItemCount == nil || records[0].Fields.ItemCount.Value == nil || *records[0].Fields.ItemCount.Value < 0 {
				return upstream()
			}
			n[i] = *records[0].Fields.ItemCount.Value
		}
		// ponytail: two indexes are counted apart, so a photo added between them can tip the difference below zero
		totals = map[string]int64{"photos": max(n[0]-n[1], 0), "videos": min(n[1], n[0]), "hidden": n[2]}
		complete = true
	case "lookup":
		// FL-1893: asks Apple about records a finished listing did not see. A rank listing is not a snapshot, so a
		// record missing from one may still be there; only this answer says it is gone. Only isDeleted is asked
		// for, so no signed address comes back.
		if q.Cursor != "" || q.AlbumID != "" || len(q.RecordIDs) == 0 || len(q.RecordIDs) > 100 {
			return bad()
		}
		asked := make([]any, 0, len(q.RecordIDs))
		seen := map[string]bool{}
		for _, id := range q.RecordIDs {
			if id == "" || len(id) > 512 || seen[id] {
				return bad()
			}
			seen[id] = true
			asked = append(asked, map[string]string{"recordName": id})
		}
		var out struct {
			Records []json.RawMessage `json:"records"`
		}
		lookup := map[string]any{"zoneID": q.Library.ZoneID, "records": asked, "desiredKeys": []string{"isDeleted"}}
		if err = b.cloud(r.Context(), e, q.Library.Area, "records/lookup", lookup, &out); err != nil {
			return err
		}
		// Answers are matched by name, never by position: an asked record Apple did not answer, or answered
		// twice, is left out, and the caller keeps it as it was rather than the whole lookup failing.
		for _, raw := range out.Records {
			var record struct {
				RecordName      string `json:"recordName"`
				ServerErrorCode string `json:"serverErrorCode"`
				RetryAfter      int    `json:"retryAfter"`
			}
			if json.Unmarshal(raw, &record) != nil || !seen[record.RecordName] {
				continue
			}
			// Apple's retryable codes back the account off; any other answer about one record is the caller's to read.
			switch record.ServerErrorCode {
			case "THROTTLED", "TRY_AGAIN_LATER", "ZONE_BUSY", "SERVICE_UNAVAILABLE":
				return fault{status: 429, code: "rate_limited", retryAfter: clampRetryAfter(record.RetryAfter)}
			}
			seen[record.RecordName] = false
			records = append(records, raw)
		}
		complete = true
	case "changes":
		zone := map[string]any{"zoneID": q.Library.ZoneID}
		if c.Token != "" {
			zone["syncToken"] = c.Token
		}
		var out struct {
			Zones []struct {
				Records         []json.RawMessage `json:"records"`
				SyncToken       string            `json:"syncToken"`
				MoreComing      bool              `json:"moreComing"`
				ServerErrorCode string            `json:"serverErrorCode"`
			} `json:"zones"`
		}
		if err = b.cloud(r.Context(), e, q.Library.Area, "changes/zone", map[string]any{"zones": []any{zone}, "resultsLimit": 2 * q.Limit}, &out); err != nil {
			return err
		}
		if len(out.Zones) != 1 || out.Zones[0].ServerErrorCode != "" || out.Zones[0].SyncToken == "" {
			return upstream()
		}
		z := out.Zones[0]
		if z.MoreComing && z.SyncToken == c.Token {
			return upstream()
		}
		records = z.Records
		complete = !z.MoreComing
		c.Token = z.SyncToken
		next = encodeCursor(c)
	default:
		return bad()
	}
	if records == nil {
		records = []json.RawMessage{}
	}
	result := map[string]any{"version": 1, "session": e, "records": records, "complete": complete, "capabilities": capabilities}
	if totals != nil {
		result["counts"] = totals
	}
	if next != "" {
		result["nextCursor"] = next
	}
	if changeCursor != "" {
		result["changeCursor"] = changeCursor
	}
	writeJSON(w, result)
	return nil
}

var sensitiveResourceKey = regexp.MustCompile(`(?i)url|token|expir|password|secret|credential|cookie|authorization|session|authattributes|scnt`)
var sensitiveResourceValue = regexp.MustCompile(`(?i)https?://|data:|bearer\s`)

func resourceValueAllowed(value any) bool {
	text, ok := value.(string)
	return !ok || !sensitiveResourceValue.MatchString(text)
}
func canonicalResource(value any) any {
	switch value := value.(type) {
	case map[string]any:
		stable := make(map[string]any, len(value))
		for key, item := range value {
			if sensitiveResourceKey.MatchString(key) || !resourceValueAllowed(item) {
				continue
			}
			stable[key] = canonicalResource(item)
		}
		return stable
	case []any:
		stable := make([]any, 0, len(value))
		for _, item := range value {
			if resourceValueAllowed(item) {
				stable = append(stable, canonicalResource(item))
			}
		}
		return stable
	default:
		return value
	}
}
func resourceFingerprint(value map[string]json.RawMessage) string {
	raw, _ := json.Marshal(value)
	var decoded any
	_ = json.Unmarshal(raw, &decoded)
	raw, _ = json.Marshal(canonicalResource(decoded))
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

// lookupResource fetches the current signed download URL, canonical fingerprint and size for a single
// resource record. Called at download start and again on mid-stream reopen if a signed URL expires.
func (b *bridge) lookupResource(ctx context.Context, e *envelope, q *request, touch func()) (target, fp string, size int64, err error) {
	var out struct {
		Records []struct {
			RecordName      string                     `json:"recordName"`
			Fields          map[string]json.RawMessage `json:"fields"`
			ServerErrorCode string                     `json:"serverErrorCode"`
			RetryAfter      int                        `json:"retryAfter"`
		} `json:"records"`
	}
	lookup := map[string]any{"zoneID": q.Library.ZoneID, "records": []any{map[string]string{"recordName": q.RecordID}}}
	if err = b.cloud(ctx, e, q.Library.Area, "records/lookup", lookup, &out); err != nil {
		var f fault
		if errors.As(err, &f) && f.code == "upstream_error" && f.why == "" {
			f.why = "lookup"
			return "", "", 0, f
		}
		return "", "", 0, err
	}
	// The lookup answered, so the idle allowance starts again for the transfer itself.
	touch()
	if len(out.Records) != 1 || out.Records[0].RecordName != q.RecordID {
		return "", "", 0, because("lookup_shape")
	}
	// A record's own error is exact protocol data, like a zone's: throttling backs the account off, a
	// record that is gone is this item's answer, anything else stays an upstream failure.
	switch code := out.Records[0].ServerErrorCode; code {
	case "":
	case "NOT_FOUND":
		return "", "", 0, unavailable("record_not_found")
	default:
		if err := (cloudFailure{ServerErrorCode: code, RetryAfter: out.Records[0].RetryAfter}).err(); err != nil {
			var f fault
			if errors.As(err, &f) && f.code == "upstream_error" {
				return "", "", 0, because("record_error")
			}
			return "", "", 0, err
		}
	}
	var field struct {
		Value map[string]json.RawMessage `json:"value"`
	}
	if json.Unmarshal(out.Records[0].Fields[q.ResourceKey], &field) != nil || len(field.Value) == 0 {
		return "", "", 0, unavailable("resource_field_missing")
	}
	value := field.Value
	if json.Unmarshal(value["downloadURL"], &target) != nil || target == "" {
		return "", "", 0, unavailable("download_url_missing")
	}
	if validateURL(target) != nil {
		return "", "", 0, because("download_url_refused")
	}
	fp = resourceFingerprint(value)
	if q.ExpectedFingerprint != "" && q.ExpectedFingerprint != fp {
		return "", "", 0, fault{status: 409, code: "resource_changed"}
	}
	if json.Unmarshal(value["size"], &size) != nil || size < 0 {
		return "", "", 0, because("size_invalid")
	}
	return target, fp, size, nil
}

// shouldRefreshDownloadURL reports upstream reopen statuses that indicate Apple's signed CDN URL
// has expired or been revoked, so a fresh records/lookup can replace it mid-stream.
func shouldRefreshDownloadURL(err error) bool {
	var f fault
	if !errors.As(err, &f) {
		return false
	}
	switch f.why {
	case "open_status_401", "open_status_403", "open_status_404", "open_status_410":
		return true
	default:
		return false
	}
}

// lookupResourceCached serves a short-TTL cached signed CDN download URL when available and matching
// the expected fingerprint, avoiding hundreds of redundant CloudKit records/lookup calls across parallel
// or ranged segments of large videos.
func (b *bridge) lookupResourceCached(ctx context.Context, e *envelope, q *request, touch func()) (target, fp string, size int64, cacheKey string, fromCache bool, err error) {
	if b.urlCache != nil && urlCacheTTL > 0 {
		cacheKey = downloadURLCacheKey(e.AppleID, q.Library, q.RecordID, q.ResourceKey)
		if entry, ok := b.urlCache.get(cacheKey, b.now()); ok {
			if q.ExpectedFingerprint != "" && q.ExpectedFingerprint != entry.fp {
				// Evict stale entry and fall through to a live CloudKit lookup rather than failing from cache.
				b.urlCache.delete(cacheKey)
			} else {
				b.stats.urlCacheHits.Add(1)
				return entry.target, entry.fp, entry.size, cacheKey, true, nil
			}
		}
		b.stats.urlCacheMisses.Add(1)
	}
	target, fp, size, err = b.lookupResource(ctx, e, q, touch)
	if err != nil {
		return "", "", 0, cacheKey, false, err
	}
	if b.urlCache != nil && urlCacheTTL > 0 && cacheKey != "" {
		b.urlCache.put(cachedDownloadURL{
			key:       cacheKey,
			target:    target,
			fp:        fp,
			size:      size,
			expiresAt: b.now().Add(urlCacheTTL),
		})
	}
	return target, fp, size, cacheKey, false, nil
}

func (b *bridge) download(w http.ResponseWriter, r *http.Request, q *request) error {
	if !validLibrary(q.Library) || q.RecordID == "" || len(q.RecordID) > 512 {
		return bad()
	}
	switch q.ResourceKey {
	case "resOriginalRes", "resOriginalVidComplRes", "resOriginalAltRes", "resJPEGFullRes", "resVidFullRes", "resVidComplRes":
	default:
		return bad()
	}
	e, err := restore(q.Session)
	if err != nil {
		return err
	}
	if e.State != "connected" {
		return fault{status: 409, code: "reauthentication_required"}
	}
	// Bounded by progress rather than a wall clock: the timer is reset by every byte read from Apple
	// or written to the caller, and cancels the transfer when nothing moves for downloadIdleTimeout.
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	idle := time.AfterFunc(downloadIdleTimeout, cancel)
	defer idle.Stop()
	touch := func() { idle.Reset(downloadIdleTimeout) }
	target, fp, size, cacheKey, fromCache, err := b.lookupResourceCached(ctx, e, q, touch)
	if err != nil {
		return err
	}
	start, end, partial, err := parseRange(r.Header.Get("Range"), size)
	if err != nil {
		return err
	}
	if size == 0 {
		session, _ := json.Marshal(e)
		w.Header().Set("X-ICloud-Session", base64.RawURLEncoding.EncodeToString(session))
		w.Header().Set("X-ICloud-Resource-Fingerprint", fp)
		w.Header().Set("X-ICloud-Resource-Size", "0")
		w.Header().Set("Accept-Ranges", "bytes")
		w.Header().Set("Content-Length", "0")
		w.Header().Set("Content-Type", "application/octet-stream")
		w.WriteHeader(http.StatusOK)
		return nil
	}
	body, typ, honoredRange, err := b.openResource(ctx, target, start, end, size, touch)
	if err != nil && fromCache && shouldRefreshDownloadURL(err) && ctx.Err() == nil {
		if b.urlCache != nil && cacheKey != "" {
			b.urlCache.delete(cacheKey)
		}
		b.stats.urlRefreshes.Add(1)
		freshTarget, freshFP, freshSize, lookupErr := b.lookupResource(ctx, e, q, touch)
		if lookupErr != nil {
			return lookupErr
		}
		if b.urlCache != nil && urlCacheTTL > 0 && cacheKey != "" {
			b.urlCache.put(cachedDownloadURL{
				key:       cacheKey,
				target:    freshTarget,
				fp:        freshFP,
				size:      freshSize,
				expiresAt: b.now().Add(urlCacheTTL),
			})
		}
		target, fp, size = freshTarget, freshFP, freshSize
		start, end, partial, err = parseRange(r.Header.Get("Range"), size)
		if err != nil {
			return err
		}
		if size == 0 {
			session, _ := json.Marshal(e)
			w.Header().Set("X-ICloud-Session", base64.RawURLEncoding.EncodeToString(session))
			w.Header().Set("X-ICloud-Resource-Fingerprint", fp)
			w.Header().Set("X-ICloud-Resource-Size", "0")
			w.Header().Set("Accept-Ranges", "bytes")
			w.Header().Set("Content-Length", "0")
			w.Header().Set("Content-Type", "application/octet-stream")
			w.WriteHeader(http.StatusOK)
			return nil
		}
		body, typ, honoredRange, err = b.openResource(ctx, target, start, end, size, touch)
	}
	// Nothing has been sent yet, so a first open that failed for a passing reason is simply tried once more.
	var opened fault
	if errors.As(err, &opened) && opened.code == "upstream_error" && ctx.Err() == nil {
		select {
		case <-ctx.Done():
		case <-time.After(openRetryDelay):
			body, typ, honoredRange, err = b.openResource(ctx, target, start, end, size, touch)
		}
	}
	if err != nil {
		return err
	}
	defer func() { body.Close() }()
	session, _ := json.Marshal(e)
	w.Header().Set("X-ICloud-Session", base64.RawURLEncoding.EncodeToString(session))
	w.Header().Set("X-ICloud-Resource-Fingerprint", fp)
	w.Header().Set("X-ICloud-Resource-Size", strconv.FormatInt(size, 10))
	w.Header().Set("Accept-Ranges", "bytes")
	if honoredRange {
		w.Header().Set("X-ICloud-Upstream-Ranges", "bytes")
	} else if partial {
		w.Header().Set("X-ICloud-Upstream-Ranges", "none")
	}
	w.Header().Set("Content-Length", strconv.FormatInt(end-start+1, 10))
	w.Header().Set("Content-Type", typ)
	status := http.StatusOK
	if partial {
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, size))
		status = http.StatusPartialContent
	}
	sink := &progressWriter{w: w, control: http.NewResponseController(w), touch: touch}
	// Clear the per-write socket deadline before returning the connection to the HTTP/1.1 keep-alive pool.
	defer func() { _ = sink.control.SetWriteDeadline(time.Time{}) }()
	b.stats.activeDownloads.Add(1)
	defer b.stats.activeDownloads.Add(-1)
	w.WriteHeader(status)
	offset := start
	for stalledReopens, totalReopens := 0, 0; ; {
		n, copyErr := io.CopyN(sink, touchReader{body, touch}, end-offset+1)
		offset += n
		if n > 0 {
			b.stats.bytesStreamed.Add(n)
		}
		if copyErr == nil {
			// Flush buffered response bytes while the write deadline is still active, before the deferred clear
			// returns the socket to the HTTP/1.1 keep-alive pool.
			_ = sink.control.SetWriteDeadline(time.Now().Add(downloadIdleTimeout))
			if flushErr := sink.control.Flush(); flushErr != nil && !errors.Is(flushErr, http.ErrNotSupported) {
				b.stats.abortedDownloads.Add(1)
				diagnose(r.URL.Path, fault{status: status, code: "stream_aborted", why: "caller_stopped_reading"})
				panic(http.ErrAbortHandler)
			}
			b.stats.completedDownloads.Add(1)
			return nil
		}
		body.Close()
		if n > 0 {
			stalledReopens = 0
		} else if totalReopens > 0 {
			stalledReopens++
		}
		// The bytes written so far are correct; the caller sees an aborted stream and resumes with a
		// Range, or restarts. A client that stopped reading, a stalled transfer or a used-up reopen
		// budget ends it here.
		if sink.err != nil || ctx.Err() != nil || stalledReopens >= downloadReopenLimit || totalReopens >= downloadTotalReopenLimit {
			why := "reopen_limit"
			if sink.err != nil {
				why = "caller_stopped_reading"
			} else if r.Context().Err() != nil {
				why = "caller_gone"
			} else if ctx.Err() != nil {
				why = "idle_timeout"
			}
			b.stats.abortedDownloads.Add(1)
			diagnose(r.URL.Path, fault{status: status, code: "stream_aborted", why: why})
			panic(http.ErrAbortHandler)
		}
		totalReopens++
		b.stats.upstreamReopens.Add(1)
		// `body` keeps the closed previous body until the reopen succeeds: the deferred Close must
		// never run on a nil interface, which would turn the abort into a logged runtime panic.
		reopened, _, _, openErr := b.openResource(ctx, target, offset, end, size, touch)
		if openErr != nil && shouldRefreshDownloadURL(openErr) && ctx.Err() == nil {
			if b.urlCache != nil && cacheKey != "" {
				b.urlCache.delete(cacheKey)
			}
			b.stats.urlRefreshes.Add(1)
			freshTarget, freshFP, freshSize, lookupErr := b.lookupResource(ctx, e, q, touch)
			if lookupErr != nil {
				b.stats.abortedDownloads.Add(1)
				diagnose(r.URL.Path, fault{status: status, code: "stream_aborted", why: "reopen_lookup_failed"})
				panic(http.ErrAbortHandler)
			}
			if freshFP != fp || freshSize != size {
				b.stats.abortedDownloads.Add(1)
				diagnose(r.URL.Path, fault{status: status, code: "stream_aborted", why: "reopen_resource_changed"})
				panic(http.ErrAbortHandler)
			}
			if b.urlCache != nil && urlCacheTTL > 0 && cacheKey != "" {
				b.urlCache.put(cachedDownloadURL{
					key:       cacheKey,
					target:    freshTarget,
					fp:        freshFP,
					size:      freshSize,
					expiresAt: b.now().Add(urlCacheTTL),
				})
			}
			target = freshTarget
			reopened, _, _, openErr = b.openResource(ctx, target, offset, end, size, touch)
		}
		if openErr != nil {
			b.stats.abortedDownloads.Add(1)
			diagnose(r.URL.Path, fault{status: status, code: "stream_aborted", why: "reopen_failed"})
			panic(http.ErrAbortHandler)
		}
		body = reopened
	}
}

// parseRange reads one `bytes=start-[end]` request range against a resource of `size` bytes. With no
// header the whole resource is selected and partial is false. Multiple or suffix ranges are refused;
// a start beyond the resource is unsatisfiable.
func parseRange(header string, size int64) (start, end int64, partial bool, err error) {
	if header == "" {
		return 0, size - 1, false, nil
	}
	spec, found := strings.CutPrefix(header, "bytes=")
	if !found || strings.Contains(spec, ",") {
		return 0, 0, false, bad()
	}
	from, to, found := strings.Cut(spec, "-")
	if !found || from == "" {
		return 0, 0, false, bad()
	}
	if start, err = strconv.ParseInt(from, 10, 64); err != nil || start < 0 {
		return 0, 0, false, bad()
	}
	end = size - 1
	if to != "" {
		if end, err = strconv.ParseInt(to, 10, 64); err != nil || end < start {
			return 0, 0, false, bad()
		}
		end = min(end, size-1)
	}
	if start >= size {
		return 0, 0, false, fault{status: 416, code: "range_not_satisfiable"}
	}
	return start, end, true, nil
}

// openResource starts the upstream transfer of bytes offset..end of a `size`-byte resource and answers
// a body that yields exactly those bytes, with the resource's media type. Apple's signed URLs serve
// ranges; a server that ignores the Range header is read from its start and the bytes before
// `offset` are discarded, so a resume still continues where the previous transfer stopped. `touch`
// reports every discarded byte as progress, so the idle timer does not expire while skipping.
func (b *bridge) openResource(ctx context.Context, target string, offset, end, size int64, touch func()) (io.ReadCloser, string, bool, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, "", false, upstream()
	}
	ranged := offset > 0 || end < size-1
	if ranged {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", offset, end))
	}
	// Signed resource URLs are self-authorizing. Never forward Apple session cookies.
	resp, err := b.http.Do(req)
	if err != nil {
		return nil, "", false, because("open_transport")
	}
	typ := resp.Header.Get("Content-Type")
	if typ == "" {
		typ = "application/octet-stream"
	}
	want := end - offset + 1
	switch {
	case ranged && resp.StatusCode == http.StatusPartialContent:
		var from, to, total int64
		if _, err := fmt.Sscanf(resp.Header.Get("Content-Range"), "bytes %d-%d/%d", &from, &to, &total); err != nil || from != offset || to != end || total != size || (resp.ContentLength >= 0 && resp.ContentLength != want) {
			resp.Body.Close()
			return nil, "", false, because("open_range_mismatch")
		}
		return resp.Body, typ, true, nil
	case resp.StatusCode == http.StatusOK:
		if resp.ContentLength >= 0 && resp.ContentLength != size {
			resp.Body.Close()
			return nil, "", false, because("open_length_mismatch")
		}
		if offset > 0 {
			if _, err := io.CopyN(io.Discard, touchReader{resp.Body, touch}, offset); err != nil {
				resp.Body.Close()
				return nil, "", false, upstream()
			}
		}
		honoredRange := !ranged && strings.EqualFold(strings.TrimSpace(resp.Header.Get("Accept-Ranges")), "bytes")
		return limitedBody{io.LimitReader(resp.Body, want), resp.Body}, typ, honoredRange, nil
	case resp.StatusCode == http.StatusTooManyRequests:
		retryAfter := parseRetryAfter(resp.Header.Get("Retry-After"), b.now())
		resp.Body.Close()
		return nil, "", false, fault{status: 429, code: "rate_limited", why: "open_status_429", retryAfter: retryAfter}
	default:
		resp.Body.Close()
		return nil, "", false, because("open_status_" + strconv.Itoa(resp.StatusCode))
	}
}

type limitedBody struct {
	io.Reader
	io.Closer
}

// touchReader reports upstream progress to the idle timer.
type touchReader struct {
	r     io.Reader
	touch func()
}

func (t touchReader) Read(p []byte) (int, error) {
	n, err := t.r.Read(p)
	if n > 0 {
		t.touch()
	}
	return n, err
}

// progressWriter gives each write to the caller its own deadline, reports progress to the idle
// timer and remembers whether the caller stopped reading.
type progressWriter struct {
	w       http.ResponseWriter
	control *http.ResponseController
	touch   func()
	err     error
}

func (p *progressWriter) Write(data []byte) (int, error) {
	// Not every ResponseWriter supports deadlines (test recorders); the idle timer still covers them.
	_ = p.control.SetWriteDeadline(time.Now().Add(downloadIdleTimeout))
	n, err := p.w.Write(data)
	if n > 0 {
		p.touch()
	}
	if err != nil {
		p.err = err
	}
	return n, err
}
func allowedHost(host string) bool {
	host = strings.ToLower(host)
	for _, suffix := range []string{"icloud.com", "icloud-content.com", "apple.com"} {
		if host == suffix || strings.HasSuffix(host, "."+suffix) {
			return true
		}
	}
	return false
}
func validateURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.User != nil || u.Fragment != "" || !allowedHost(u.Hostname()) || (u.Port() != "" && u.Port() != "443") {
		return bad()
	}
	return nil
}
func publicIP(ip netip.Addr) bool {
	ip = ip.Unmap()
	if !ip.IsValid() || !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsUnspecified() {
		return false
	}
	// Include nonpublic special-purpose ranges not covered by netip.IsPrivate.
	for _, cidr := range []string{"0.0.0.0/8", "100.64.0.0/10", "192.0.0.0/24", "192.0.2.0/24", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "240.0.0.0/4", "2001:db8::/32", "2001::/23", "64:ff9b::/96", "64:ff9b:1::/48", "100::/64", "2002::/16", "fec0::/10", "::/96"} {
		if netip.MustParsePrefix(cidr).Contains(ip) {
			return false
		}
	}
	return true
}
func safeClient() *http.Client {
	transport := &http.Transport{Proxy: nil, ForceAttemptHTTP2: true, TLSHandshakeTimeout: 15 * time.Second, ResponseHeaderTimeout: responseHeaderTimeout, IdleConnTimeout: 60 * time.Second, MaxIdleConns: 200, MaxIdleConnsPerHost: 100}
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil || port != "443" || !allowedHost(host) {
			return nil, bad()
		}
		ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		if err != nil || len(ips) == 0 {
			return nil, upstream()
		}
		for _, ip := range ips {
			if !publicIP(ip) {
				return nil, bad()
			}
		}
		dialer := net.Dialer{Timeout: 20 * time.Second, KeepAlive: 30 * time.Second}
		for _, ip := range ips {
			conn, dialErr := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
			if dialErr == nil {
				return conn, nil
			}
		}
		return nil, upstream()
	}
	return &http.Client{Transport: transport, CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if len(via) >= 5 {
			return bad()
		}
		return validateURL(req.URL.String())
	}}
}
func envDefault(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}
func envDuration(key string, fallback, minVal, maxVal time.Duration) time.Duration {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback
	}
	var d time.Duration
	if parsed, err := time.ParseDuration(raw); err == nil {
		d = parsed
	} else if secs, err := strconv.Atoi(raw); err == nil {
		d = time.Duration(secs) * time.Second
	} else {
		return fallback
	}
	return min(max(d, minVal), maxVal)
}
func main() {
	// Suppress upstream auth debug/error text: it is not safe application telemetry.
	fs.GetConfig(context.Background()).LogLevel = fs.LogLevelEmergency
	fs.GetConfig(context.Background()).Dump = 0
	log.SetOutput(io.Discard)
	downloadIdleTimeout = envDuration("ICLOUD_BRIDGE_IDLE_TIMEOUT", downloadIdleTimeout, 15*time.Second, 30*time.Minute)
	responseHeaderTimeout = envDuration("ICLOUD_BRIDGE_RESPONSE_HEADER_TIMEOUT", responseHeaderTimeout, 10*time.Second, 10*time.Minute)
	token, err := os.ReadFile(envDefault("ICLOUD_BRIDGE_TOKEN_FILE", "/run/secrets/icloud_bridge_token"))
	token = bytes.TrimSpace(token)
	if err != nil || len(token) < 32 {
		fmt.Fprintln(os.Stderr, "Bridge token file missing or invalid.")
		os.Exit(1)
	}
	addr := envDefault("ICLOUD_BRIDGE_LISTEN", ":9443")
	server := &http.Server{Addr: addr, Handler: newBridge(token), ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 120 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16 << 10, ErrorLog: log.New(io.Discard, "", 0)}
	sigCtx, stopSignals := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stopSignals()
	go func() {
		<-sigCtx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdownCtx)
	}()
	cert, key := os.Getenv("ICLOUD_BRIDGE_TLS_CERT_FILE"), os.Getenv("ICLOUD_BRIDGE_TLS_KEY_FILE")
	if cert != "" && key != "" {
		err = server.ListenAndServeTLS(cert, key)
	} else {
		host, _, splitErr := net.SplitHostPort(addr)
		ip, parseErr := netip.ParseAddr(host)
		if os.Getenv("ICLOUD_BRIDGE_ALLOW_LOOPBACK_HTTP") != "true" || splitErr != nil || parseErr != nil || !ip.IsLoopback() {
			fmt.Fprintln(os.Stderr, "TLS certificate and key files are required.")
			os.Exit(1)
		}
		err = server.ListenAndServe()
	}
	if err != nil && !errors.Is(err, http.ErrServerClosed) {
		fmt.Fprintln(os.Stderr, "Bridge server failed.")
		os.Exit(1)
	}
}
