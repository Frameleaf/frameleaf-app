package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/rclone/rclone/backend/iclouddrive/api"
)

type transportFunc func(*http.Request) (*http.Response, error)

func (f transportFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

const testToken = "01234567890123456789012345678901"

func TestDependencyProvenance(t *testing.T) {
	version := capabilities["rcloneVersion"].(string)
	for file, expected := range map[string][]string{
		"go.mod":                    {"github.com/rclone/rclone " + version + "\n"},
		"licenses/rclone/NOTICE.md": {version, revision},
		"api.md":                    {version, revision},
	} {
		body, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		for _, value := range expected {
			if !bytes.Contains(body, []byte(value)) {
				t.Errorf("%s does not match reported Rclone provenance: %s", file, value)
			}
		}
	}
	b := newBridge([]byte(testToken))
	w := httptest.NewRecorder()
	b.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/health", nil))
	var health struct {
		Commit string `json:"rcloneCommit"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &health); err != nil {
		t.Fatal(err)
	}
	if w.Code != http.StatusOK || health.Commit != revision {
		t.Fatal("health response does not match reported Rclone provenance")
	}
}

func testSession(t *testing.T) json.RawMessage {
	t.Helper()
	e := &envelope{Version: 1, State: "connected", AppleID: "test@example.com", Upstream: api.NewSession()}
	if err := json.Unmarshal([]byte(`{"webservices":{"ckdatabasews":{"url":"https://p01-ckdatabasews.icloud.com","status":"active"}}}`), &e.Upstream.AccountInfo); err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(e)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}
func call(t *testing.T, b *bridge, path string, q any) *httptest.ResponseRecorder {
	t.Helper()
	raw, err := json.Marshal(q)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(raw))
	req.Header.Set("Authorization", "Bearer "+testToken)
	w := httptest.NewRecorder()
	b.ServeHTTP(w, req)
	return w
}
func response(body string) *http.Response {
	return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body)), ContentLength: int64(len(body))}
}
func TestProtocolAndRawPagination(t *testing.T) {
	b := newBridge([]byte(testToken))
	page := 0
	b.http = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		if r.Method != "POST" || !strings.HasSuffix(r.URL.Path, "/records/query") {
			t.Fatalf("wrong endpoint: %s", r.URL.Path)
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		if _, ok := body["desiredKeys"]; ok {
			t.Fatal("raw fields must not be projected")
		}
		page++
		switch page {
		case 1:
			return response(`{"records":[{"recordName":"master-1","recordType":"CPLMaster","recordChangeTag":"rev1","fields":{"resOriginalRes":{"value":{"size":3,"fileChecksum":"abc","downloadURL":"https://asset.icloud-content.com/old"}}}},{"recordName":"unrelated","recordType":"CPLMaster"}]}`), nil
		case 2:
			return response(`{"records":[{"recordName":"asset-1","recordType":"CPLAsset","recordChangeTag":"rev2","fields":{"masterRef":{"value":{"recordName":"master-1"}},"unknownFutureField":{"value":"kept"}}}]}`), nil
		default:
			return response(`{"records":[]}`), nil
		}
	})}
	q := request{Session: testSession(t), Kind: "assets", Library: &library{Area: "private", ZoneID: map[string]string{"zoneName": "PrimarySync"}}, Limit: 1}
	for i := 0; i < 3; i++ {
		w := call(t, b, "/v1/inventory", q)
		if w.Code != 200 {
			t.Fatalf("page %d: %d %s", i, w.Code, w.Body)
		}
		var out struct {
			Records  []json.RawMessage `json:"records"`
			Next     string            `json:"nextCursor"`
			Complete bool              `json:"complete"`
		}
		if json.Unmarshal(w.Body.Bytes(), &out) != nil {
			t.Fatal("invalid output")
		}
		if i == 0 && !bytes.Contains(out.Records[0], []byte("fileChecksum")) {
			t.Fatal("resource fields lost")
		}
		if i == 1 && !bytes.Contains(out.Records[0], []byte("unknownFutureField")) {
			t.Fatal("asset relationship lost across pages")
		}
		if out.Complete != (i == 2) {
			t.Fatal("wrong completion")
		}
		q.Cursor = out.Next
	}
	// A cursor from assets cannot be reused for another library/kind.
	q.Kind = "albums"
	q.Cursor = encodeCursor(cursor{Scope: "wrong"})
	if call(t, b, "/v1/inventory", q).Code != 400 {
		t.Fatal("unbound cursor accepted")
	}
}
func TestAlbumsPreserveParentsAndDuplicateNames(t *testing.T) {
	b := newBridge([]byte(testToken))
	calls := 0
	b.http = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if calls == 1 {
			return response(`{"records":[{"recordName":"a1","fields":{"albumNameEnc":{"value":"VHJpcA=="},"parentId":{"value":"parent1"}}}],"continuationMarker":"page2"}`), nil
		}
		if body["continuationMarker"] != "page2" {
			t.Fatal("missing continuation")
		}
		return response(`{"records":[{"recordName":"a2","fields":{"albumNameEnc":{"value":"VHJpcA=="},"parentId":{"value":"parent2"}}}]}`), nil
	})}
	q := request{Session: testSession(t), Kind: "albums", Library: &library{Area: "private", ZoneID: map[string]string{"zoneName": "PrimarySync"}}}
	w := call(t, b, "/v1/inventory", q)
	var out map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	q.Cursor = out["nextCursor"].(string)
	w = call(t, b, "/v1/inventory", q)
	if w.Code != 200 || !strings.Contains(w.Body.String(), "parent2") || !strings.Contains(w.Body.String(), "a2") {
		t.Fatal("album identity lost")
	}
}
func TestAlbumsOfAFolderFilterByParent(t *testing.T) {
	b := newBridge([]byte(testToken))
	var filters []any
	b.http = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		query := body["query"].(map[string]any)
		filters = nil
		if f, ok := query["filterBy"].([]any); ok {
			filters = f
		}
		if body["continuationMarker"] == nil {
			return response(`{"records":[{"recordName":"c1","fields":{"parentId":{"value":"folder-1"}}}],"continuationMarker":"page2"}`), nil
		}
		return response(`{"records":[]}`), nil
	})}
	lib := &library{Area: "private", ZoneID: map[string]string{"zoneName": "PrimarySync"}}
	// The root listing sends no filter.
	q := request{Session: testSession(t), Kind: "albums", Library: lib}
	if call(t, b, "/v1/inventory", q).Code != 200 || filters != nil {
		t.Fatalf("root listing filtered: %v", filters)
	}
	// A folder's listing filters by parentId and binds its cursor to the folder.
	q.AlbumID = "folder-1"
	w := call(t, b, "/v1/inventory", q)
	if w.Code != 200 || len(filters) != 1 {
		t.Fatalf("folder listing not filtered: %d %v", w.Code, filters)
	}
	f := filters[0].(map[string]any)
	if f["fieldName"] != "parentId" || f["comparator"] != "EQUALS" || f["fieldValue"].(map[string]any)["value"] != "folder-1" {
		t.Fatalf("wrong filter: %v", f)
	}
	var out map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	q.Cursor = out["nextCursor"].(string)
	if call(t, b, "/v1/inventory", q).Code != 200 || len(filters) != 1 {
		t.Fatal("folder cursor lost its filter")
	}
	q.AlbumID = "folder-2"
	if call(t, b, "/v1/inventory", q).Code != 400 {
		t.Fatal("folder cursor accepted for another folder")
	}
	q.AlbumID = ""
	if call(t, b, "/v1/inventory", q).Code != 400 {
		t.Fatal("folder cursor accepted for the root listing")
	}
	if capabilities["nestedAlbums"] != true {
		t.Fatal("nestedAlbums capability missing")
	}
}
func TestDownloadFreshResourceAndSession(t *testing.T) {
	b := newBridge([]byte(testToken))
	calls := 0
	b.http = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		if calls == 1 {
			if !strings.HasSuffix(r.URL.Path, "/records/lookup") {
				t.Fatal("download did not refresh record")
			}
			resp := response(`{"records":[{"recordName":"master-1","fields":{"filenameEnc":{"value":"SU1HXzAwMDEuSEVJQw==","type":"ENCRYPTED_BYTES"},"itemType":{"value":"public.heic","type":"STRING"},"assetDate":{"value":1720000000000,"type":"TIMESTAMP"},"isHidden":{"value":false},"keywords":{"value":["family"]},"resOriginalRes":{"value":{"downloadURL":"https://asset.icloud-content.com/fresh","size":3,"fileChecksum":"abc"}}}}]}`)
			resp.Header.Add("Set-Cookie", "fresh=cookie; Secure")
			return resp, nil
		}
		if r.URL.Path != "/fresh" || r.Header.Get("Cookie") != "" {
			t.Fatal("signed URL or session isolation failed")
		}
		resp := response("abc")
		resp.Header.Set("Content-Type", "image/jpeg")
		return resp, nil
	})}
	q := request{Session: testSession(t), Library: &library{Area: "private", ZoneID: map[string]string{"zoneName": "PrimarySync"}}, RecordID: "master-1", ResourceKey: "resOriginalRes"}
	w := call(t, b, "/v1/download", q)
	if w.Code != 200 || w.Body.String() != "abc" || w.Header().Get("X-ICloud-Resource-Size") != "3" {
		t.Fatalf("bad download: %d %s", w.Code, w.Body)
	}
	raw, err := base64.RawURLEncoding.DecodeString(w.Header().Get("X-ICloud-Session"))
	if err != nil || !bytes.Contains(raw, []byte("fresh")) {
		t.Fatal("updated session missing")
	}
	if w.Header().Get("X-ICloud-Resource-Fingerprint") == "" {
		t.Fatal("fingerprint missing")
	}
	calls = 0
	q.ExpectedFingerprint = "stale"
	w = call(t, b, "/v1/download", q)
	if w.Code != 409 || calls != 1 {
		t.Fatal("stale version downloaded")
	}
}
func TestSafetyBoundaries(t *testing.T) {
	for _, raw := range []string{"http://apple.com/a", "https://icloud.com.evil.test/a", "https://evil.test/a", "https://user@apple.com/a", "https://apple.com:444/a", "https://127.0.0.1/a", "https://apple.com/a#fragment"} {
		if validateURL(raw) == nil {
			t.Fatalf("unsafe URL accepted %s", raw)
		}
	}
	for _, raw := range []string{"127.0.0.1", "10.0.0.1", "169.254.169.254", "100.64.0.1", "::1", "::ffff:192.168.1.1", "2001:db8::1"} {
		if publicIP(netip.MustParseAddr(raw)) {
			t.Fatalf("nonpublic address accepted %s", raw)
		}
	}
	if !publicIP(netip.MustParseAddr("1.1.1.1")) {
		t.Fatal("public address rejected")
	}
	b := newBridge([]byte(testToken))
	req := httptest.NewRequest(http.MethodGet, "/v1/capabilities", nil)
	w := httptest.NewRecorder()
	b.ServeHTTP(w, req)
	if w.Code != 401 {
		t.Fatal("missing token accepted")
	}
	q := map[string]any{"session": json.RawMessage(`null`), "kind": "assets", "endpoint": "https://evil.test"}
	if call(t, b, "/v1/inventory", q).Code != 400 {
		t.Fatal("arbitrary endpoint accepted")
	}
	// A valid envelope and request must reach service-host validation before any outbound request.
	for _, host := range []string{"https://evil.test", "https://icloud.com.evil.test"} {
		e, err := restore(testSession(t))
		if err != nil {
			t.Fatal(err)
		}
		e.Upstream.AccountInfo.Webservices[api.WsPhotos].URL = host
		session, err := json.Marshal(e)
		if err != nil {
			t.Fatal(err)
		}
		calls := 0
		b.http = &http.Client{Transport: transportFunc(func(*http.Request) (*http.Response, error) {
			calls++
			return response(`{"records":[]}`), nil
		})}
		w := call(t, b, "/v1/inventory", request{Session: session, Kind: "albums", Library: &library{Area: "private", ZoneID: map[string]string{"zoneName": "PrimarySync"}}})
		if w.Code != 400 || calls != 0 {
			t.Fatalf("service host accepted: status=%d outbound=%d", w.Code, calls)
		}
	}
	if call(t, b, "/v1/auth", map[string]string{"action": "bogus"}).Code != 400 {
		t.Fatal("invalid action accepted")
	}
	q = map[string]any{"session": testSession(t), "kind": "assets", "library": map[string]any{"area": "private", "zoneID": map[string]string{"zoneName": "CMM-shared"}}}
	if call(t, b, "/v1/inventory", q).Code != 400 {
		t.Fatal("unsupported zone accepted")
	}
	// Never echo upstream body/error details.
	b.http = &http.Client{Transport: transportFunc(func(*http.Request) (*http.Response, error) { return nil, fmtSecretError{} })}
	q = map[string]any{"session": testSession(t), "kind": "albums", "library": map[string]any{"area": "private", "zoneID": map[string]string{"zoneName": "PrimarySync"}}}
	w = call(t, b, "/v1/inventory", q)
	if w.Code != 502 || strings.Contains(w.Body.String(), "SECRET") {
		t.Fatal("upstream error leaked")
	}
}

type fmtSecretError struct{}

func (fmtSecretError) Error() string { return "SECRET signed URL token" }
func TestRestoreUsesAppleClientID(t *testing.T) {
	e := &envelope{Version: 1, AppleID: "test@example.com", Upstream: api.NewSession()}
	e.Upstream.ClientID = e.Upstream.FrameID // what bridges before #914 stored
	raw, _ := json.Marshal(e)
	restored, err := restore(raw)
	if err != nil || restored.Upstream.ClientID != appleClientID {
		t.Fatal("restored session must sign in with Apple's web client ID")
	}
}
func TestPendingSessionRestorationAndPCS(t *testing.T) {
	raw := testSession(t)
	e, err := restore(raw)
	if err != nil {
		t.Fatal(err)
	}
	e.State = "awaiting-device-approval"
	raw, _ = json.Marshal(e)
	e, err = restore(raw)
	if err != nil || e.State != "awaiting-device-approval" {
		t.Fatal("pending session lost")
	}
	b := newBridge([]byte(testToken))
	calls := 0
	b.http = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		resp := response(`{"status":"pending"}`)
		return resp, nil
	})}
	if err = b.approval(context.Background(), e); err != nil || calls != 1 || e.State != "awaiting-device-approval" {
		t.Fatal("PCS must make one attempt")
	}
	b.http = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		resp := response(`{"status":"success"}`)
		resp.Header.Add("Set-Cookie", "X-APPLE-WEBAUTH-PCS-Photos=p; Secure")
		resp.Header.Add("Set-Cookie", "X-APPLE-WEBAUTH-PCS-Sharing=s; Secure")
		return resp, nil
	})}
	if err = b.approval(context.Background(), e); err != nil || calls != 2 || e.State != "connected" {
		t.Fatal("PCS approval did not connect")
	}
}
func TestFingerprintIgnoresURLRefresh(t *testing.T) {
	a := map[string]json.RawMessage{"size": json.RawMessage(`3`), "fileChecksum": json.RawMessage(`"a"`), "downloadURL": json.RawMessage(`"old"`)}
	first := resourceFingerprint(a)
	a["downloadURL"] = json.RawMessage(`"new"`)
	if first != resourceFingerprint(a) {
		t.Fatal("URL refresh changed identity")
	}
	a["fileChecksum"] = json.RawMessage(`"b"`)
	if first == resourceFingerprint(a) {
		t.Fatal("content version did not change")
	}
}

func TestFingerprintCanonicalCrossLanguageFixture(t *testing.T) {
	var descriptor map[string]json.RawMessage
	raw := `{"size":3,"nested":{"z":2,"a":"<&>\u2028","2":"two","10":"ten","downloadURL":"old","accessToken":"secret"},"fileChecksum":"abc","downloadURL":"old","expiresAt":100,"password":"private","cookies":"private","arbitrary":"https://signed-url.test/private"}`
	if err := json.Unmarshal([]byte(raw), &descriptor); err != nil {
		t.Fatal(err)
	}
	const expected = "8839c995f94ca1d27ae4346d4d5ceb1b4bb2e750637b61864ebc78632f5c7b11"
	if resourceFingerprint(descriptor) != expected {
		t.Fatal("Go and TypeScript canonical fingerprint mismatch")
	}
	raw = `{"fileChecksum":"abc","nested":{"10":"ten","2":"two","a":"<&>\u2028","z":2,"downloadURL":"new"},"size":3}`
	descriptor = nil
	if err := json.Unmarshal([]byte(raw), &descriptor); err != nil {
		t.Fatal(err)
	}
	if resourceFingerprint(descriptor) != expected {
		t.Fatal("JSONB key reordering changed the fingerprint")
	}
}

func TestSanitizedCloudKitFailures(t *testing.T) {
	for _, tc := range []struct {
		name       string
		status     int
		body       string
		wantStatus int
		code       string
	}{
		{"http throttle", 429, `SECRET upstream body`, 429, "rate_limited"},
		{"top throttle", 200, `{"serverErrorCode":"THROTTLED","reason":"SECRET"}`, 429, "rate_limited"},
		{"error code throttle", 503, `{"errorCode":"THROTTLED","reason":"SECRET"}`, 429, "rate_limited"},
		{"zone throttle", 200, `{"zones":[{"serverErrorCode":"THROTTLED","reason":"SECRET"}]}`, 429, "rate_limited"},
		{"top expired", 400, `{"serverErrorCode":"CHANGE_TOKEN_EXPIRED","reason":"SECRET"}`, 409, "invalid_change_token"},
		{"zone expired", 200, `{"zones":[{"serverErrorCode":"CHANGE_TOKEN_EXPIRED","reason":"SECRET"}]}`, 409, "invalid_change_token"},
		{"unknown zone", 200, `{"zones":[{"serverErrorCode":"ZONE_NOT_FOUND","reason":"SECRET"}]}`, 502, "upstream_error"},
		{"unknown top", 200, `{"serverErrorCode":"BAD_REQUEST","reason":"CHANGE_TOKEN_EXPIRED SECRET"}`, 502, "upstream_error"},
		{"record conflict", 409, `{"serverErrorCode":"CONFLICT","reason":"SECRET"}`, 502, "upstream_error"},
		{"unrecognized alias", 200, `{"serverErrorCode":"TOKEN_EXPIRED","reason":"SECRET"}`, 502, "upstream_error"},
		{"numeric error", 200, `{"serverErrorCode":21,"reason":"SECRET"}`, 502, "upstream_error"},
		{"auth precedence", 401, `{"serverErrorCode":"CHANGE_TOKEN_EXPIRED","reason":"SECRET"}`, 409, "reauthentication_required"},
		{"malformed", 503, `SECRET`, 502, "upstream_error"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			b := newBridge([]byte(testToken))
			b.http = &http.Client{Transport: transportFunc(func(*http.Request) (*http.Response, error) {
				r := response(tc.body)
				r.StatusCode = tc.status
				return r, nil
			})}
			q := request{Session: testSession(t), Kind: "changes", Library: &library{Area: "private", ZoneID: map[string]string{"zoneName": "PrimarySync"}}}
			w := call(t, b, "/v1/inventory", q)
			var result struct {
				Version int `json:"version"`
				Error   struct {
					Code    string `json:"code"`
					Message string `json:"message"`
				} `json:"error"`
			}
			if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
			if w.Code != tc.wantStatus || result.Version != 1 || result.Error.Code != tc.code || result.Error.Message == "" || strings.Contains(w.Body.String(), "SECRET") {
				t.Fatalf("unexpected sanitized failure: %d %s", w.Code, w.Body)
			}
		})
	}
}

func TestPCSRateLimitIsNotReauthentication(t *testing.T) {
	b := newBridge([]byte(testToken))
	b.http = &http.Client{Transport: transportFunc(func(*http.Request) (*http.Response, error) {
		r := response("SECRET")
		r.StatusCode = 429
		return r, nil
	})}
	w := call(t, b, "/v1/auth", request{Session: testSession(t), Action: "device-approval"})
	if w.Code != 429 || !strings.Contains(w.Body.String(), `"code":"rate_limited"`) || strings.Contains(w.Body.String(), "SECRET") {
		t.Fatalf("PCS throttle lost: %d %s", w.Code, w.Body)
	}
}

func TestPCSUpstreamFailureIsNotReauthentication(t *testing.T) {
	b := newBridge([]byte(testToken))
	b.http = &http.Client{Transport: transportFunc(func(*http.Request) (*http.Response, error) {
		r := response("SECRET")
		r.StatusCode = 503
		return r, nil
	})}
	w := call(t, b, "/v1/auth", request{Session: testSession(t), Action: "device-approval"})
	if w.Code != 502 || !strings.Contains(w.Body.String(), `"code":"upstream_error"`) || strings.Contains(w.Body.String(), "SECRET") {
		t.Fatalf("transient approval failure forced a new sign-in: %d %s", w.Code, w.Body)
	}
}

func TestPCSHTTP423PreservesApprovalSession(t *testing.T) {
	for _, state := range []string{"awaiting-device-approval", "connected"} {
		t.Run(state, func(t *testing.T) {
			b := newBridge([]byte(testToken))
			calls := 0
			b.http = &http.Client{Transport: transportFunc(func(*http.Request) (*http.Response, error) {
				calls++
				r := response("SECRET provider response")
				r.StatusCode = 423
				r.Header.Add("Set-Cookie", "pending=rotated; Secure")
				return r, nil
			})}
			e, err := restore(testSession(t))
			if err != nil {
				t.Fatal(err)
			}
			e.State = state
			session, err := json.Marshal(e)
			if err != nil {
				t.Fatal(err)
			}
			w := call(t, b, "/v1/auth", request{Session: session, Action: "device-approval"})
			var result struct {
				State   string          `json:"state"`
				Session json.RawMessage `json:"session"`
			}
			if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
			if w.Code != 200 || calls != 1 || result.State != "awaiting-device-approval" || strings.Contains(w.Body.String(), "SECRET") {
				t.Fatalf("approval lost: %d %s", w.Code, w.Body)
			}
			restored, err := restore(result.Session)
			if err != nil || restored.State != "awaiting-device-approval" || !bytes.Contains(result.Session, []byte("rotated")) {
				t.Fatal("pending session not retained")
			}
			w = call(t, b, "/v1/auth", request{Session: result.Session, Action: "device-approval"})
			if w.Code != 200 || calls != 2 {
				t.Fatal("subsequent approval action rejected")
			}
		})
	}
}

func inventoryPage(t *testing.T, b *bridge, q request) (records []json.RawMessage, next string, complete bool) {
	t.Helper()
	w := call(t, b, "/v1/inventory", q)
	if w.Code != 200 {
		t.Fatalf("inventory failed: %d %s", w.Code, w.Body)
	}
	var out struct {
		Records  []json.RawMessage `json:"records"`
		Next     string            `json:"nextCursor"`
		Complete bool              `json:"complete"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out.Records, out.Next, out.Complete
}

func TestLibrariesWalkPrivateThenSharedDatabase(t *testing.T) {
	b := newBridge([]byte(testToken))
	var areas []string
	var bodies []map[string]any
	b.http = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		if !strings.HasSuffix(r.URL.Path, "/changes/database") {
			t.Fatalf("wrong endpoint: %s", r.URL.Path)
		}
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		bodies = append(bodies, body)
		area := strings.Split(strings.TrimPrefix(r.URL.Path, "/database/1/com.apple.photos.cloud/production/"), "/")[0]
		areas = append(areas, area)
		switch len(areas) {
		case 1:
			return response(`{"zones":[{"zoneID":{"zoneName":"PrimarySync"}},{"zoneID":{"zoneName":"CMM-ignored"}}],"syncToken":"tok1","moreComing":true,"continuationMarker":"m1"}`), nil
		case 2:
			return response(`{"zones":[],"syncToken":"tok2","moreComing":false}`), nil
		default:
			return response(`{"zones":[{"zoneID":{"zoneName":"SharedSync-abc","ownerRecordName":"_owner"}}],"syncToken":"tok3"}`), nil
		}
	})}
	q := request{Session: testSession(t), Kind: "libraries"}
	records, next, complete := inventoryPage(t, b, q)
	if complete || next == "" || len(records) != 1 || !bytes.Contains(records[0], []byte(`"area":"private"`)) {
		t.Fatalf("first private page wrong: complete=%v records=%d", complete, len(records))
	}
	q.Cursor = next
	records, next, complete = inventoryPage(t, b, q)
	if complete || next == "" || len(records) != 0 {
		t.Fatal("private continuation must stay in the private phase until the database is drained")
	}
	if bodies[1]["syncToken"] != "tok1" || bodies[1]["continuationMarker"] != "m1" {
		t.Fatalf("continuation not forwarded: %v", bodies[1])
	}
	q.Cursor = next
	records, next, complete = inventoryPage(t, b, q)
	if !complete || next != "" || len(records) != 1 || !bytes.Contains(records[0], []byte(`"area":"shared"`)) {
		t.Fatalf("shared phase wrong: complete=%v next=%q records=%d", complete, next, len(records))
	}
	if strings.Join(areas, ",") != "private,private,shared" {
		t.Fatalf("database order wrong: %v", areas)
	}
	if _, ok := bodies[2]["syncToken"]; ok {
		t.Fatal("private sync token leaked into the shared database query")
	}
}

// FL-1956: SharedCollection zones (iOS 27 Shared Albums) are listed only when asked for, marked collection and
// named from their share; a zone whose share cannot be read is still listed, untitled, and never fails the walk.
func TestSharedCollectionsAreOptInAndNamedFromTheirShare(t *testing.T) {
	b := newBridge([]byte(testToken))
	var paths []string
	var lookups []map[string]any
	b.http = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		path := strings.TrimPrefix(r.URL.Path, "/database/1/com.apple.photos.cloud/production/")
		paths = append(paths, path)
		switch path {
		case "private/changes/database":
			return response(`{"zones":[{"zoneID":{"zoneName":"PrimarySync"}},{"zoneID":{"zoneName":"SharedCollection-A"}},{"zoneID":{"zoneName":"SharedCollection-"}},{"zoneID":"odd"}],"syncToken":"t1"}`), nil
		case "shared/changes/database":
			return response(`{"zones":[{"zoneID":{"zoneName":"SharedCollection-B","ownerRecordName":"_other"}},{"zoneID":{"zoneName":"SharedCollection-C","ownerRecordName":"_other"}}],"syncToken":"t2"}`), nil
		case "private/records/lookup", "shared/records/lookup":
			lookups = append(lookups, body)
			zone := body["zoneID"].(map[string]any)["zoneName"]
			switch zone {
			case "SharedCollection-A":
				return response(`{"records":[{"recordName":"cloudkit.zoneshare","recordType":"cloudkit.share","fields":{"cloudkit.title":{"value":" Wallpapers "}}}]}`), nil
			case "SharedCollection-B":
				return response(`{"records":[{"recordName":"cloudkit.zoneshare","serverErrorCode":"NOT_FOUND"}]}`), nil
			}
			return &http.Response{StatusCode: 500, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(`{}`))}, nil
		case "shared/changes/zone":
			zone := body["zones"].([]any)[0].(map[string]any)
			if zone["desiredRecordTypes"].([]any)[0] != "cloudkit.share" {
				t.Fatalf("change feed not narrowed to the share: %v", zone)
			}
			if zone["zoneID"].(map[string]any)["zoneName"] == "SharedCollection-B" {
				return response(`{"zones":[{"records":[{"recordType":"cloudkit.share","fields":{"cloudkit.title":{"value":"Joined"}}}],"syncToken":"z"}]}`), nil
			}
			return response(`{"zones":[{"records":[{"recordType":"cloudkit.share","fields":{"cloudkit.title":{"value":7}}}]}]}`), nil
		}
		t.Fatalf("unexpected call: %s", path)
		return nil, nil
	})}
	walk := func(collections bool) []map[string]any {
		var rows []map[string]any
		q := request{Session: testSession(t), Kind: "libraries", Collections: collections}
		for {
			records, next, complete := inventoryPage(t, b, q)
			for _, raw := range records {
				var row map[string]any
				_ = json.Unmarshal(raw, &row)
				rows = append(rows, row)
			}
			if complete {
				return rows
			}
			q.Cursor = next
		}
	}
	if rows := walk(false); len(rows) != 1 || rows[0]["collection"] != nil || len(paths) != 2 {
		t.Fatalf("a server that did not ask must see only its libraries: %v %v", rows, paths)
	}
	rows := walk(true)
	if len(rows) != 4 || rows[0]["collection"] != nil {
		t.Fatalf("collections not listed beside the library: %v", rows)
	}
	want := []struct{ zone, area, title string }{{"SharedCollection-A", "private", "Wallpapers"}, {"SharedCollection-B", "shared", "Joined"}, {"SharedCollection-C", "shared", ""}}
	for i, w := range want {
		row := rows[i+1]
		title, _ := row["title"].(string)
		if row["collection"] != true || row["area"] != w.area || row["zoneID"].(map[string]any)["zoneName"] != w.zone || title != w.title {
			t.Fatalf("collection %d wrong: %v", i, row)
		}
	}
	if lookups[1]["zoneID"].(map[string]any)["ownerRecordName"] != "_other" {
		t.Fatal("a joined album is asked for by its name and its owner")
	}
}

// Throttling on one album's share or a spent title budget leaves the albums untitled; the libraries still list.
func TestSharedCollectionTitlesNeverFailTheLibraries(t *testing.T) {
	for _, tc := range []struct {
		name    string
		budget  time.Duration
		lookups int
	}{{"throttled", time.Minute, 1}, {"budget spent", 0, 0}} {
		t.Run(tc.name, func(t *testing.T) {
			defer func(old time.Duration) { titleBudget = old }(titleBudget)
			titleBudget = tc.budget
			b := newBridge([]byte(testToken))
			lookups := 0
			b.http = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
				switch {
				case strings.HasSuffix(r.URL.Path, "/changes/database"):
					return response(`{"zones":[{"zoneID":{"zoneName":"PrimarySync"}},{"zoneID":{"zoneName":"SharedCollection-A"}},{"zoneID":{"zoneName":"SharedCollection-B"}}],"syncToken":"t"}`), nil
				case strings.HasSuffix(r.URL.Path, "/records/lookup"):
					lookups++
					return &http.Response{StatusCode: 429, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(`{}`))}, nil
				}
				t.Fatalf("unexpected call: %s", r.URL.Path)
				return nil, nil
			})}
			records, _, _ := inventoryPage(t, b, request{Session: testSession(t), Kind: "libraries", Collections: true})
			if len(records) != 3 || lookups != tc.lookups {
				t.Fatalf("records=%d lookups=%d", len(records), lookups)
			}
			for _, raw := range records[1:] {
				if !bytes.Contains(raw, []byte(`"collection":true`)) || bytes.Contains(raw, []byte(`"title"`)) {
					t.Fatalf("album not listed untitled: %s", raw)
				}
			}
		})
	}
}

func TestSharedCollectionZonesAreValidOnlyForTheirPhotos(t *testing.T) {
	b := newBridge([]byte(testToken))
	calls := 0
	b.http = &http.Client{Transport: transportFunc(func(*http.Request) (*http.Response, error) {
		calls++
		return response(`{"records":[],"zones":[{"records":[],"syncToken":"z"}]}`), nil
	})}
	album := &library{Area: "shared", ZoneID: map[string]string{"zoneName": "SharedCollection-B", "ownerRecordName": "_other"}}
	for _, q := range []request{
		{Session: testSession(t), Kind: "albums", Library: album},
		{Session: testSession(t), Kind: "memberships", Library: album, AlbumID: "x"},
		{Session: testSession(t), Kind: "assets", Library: album, SmartAlbum: "SCREENSHOT"},
		{Session: testSession(t), Kind: "assets", Library: album, Collections: true},
		{Session: testSession(t), Kind: "assets", Library: &library{Area: "private", ZoneID: map[string]string{"zoneName": "SharedCollection-"}}},
	} {
		if w := call(t, b, "/v1/inventory", q); w.Code != 400 {
			t.Fatalf("accepted: %+v %d", q.Kind, w.Code)
		}
	}
	if calls != 0 {
		t.Fatal("a refused request must not reach Apple")
	}
	inventoryPage(t, b, request{Session: testSession(t), Kind: "assets", Library: album})
	inventoryPage(t, b, request{Session: testSession(t), Kind: "changes", Library: album})
	if calls != 2 {
		t.Fatalf("a shared album's photos and changes are listed: %d calls", calls)
	}
}

func TestMembershipsPaginateByAssetRecords(t *testing.T) {
	b := newBridge([]byte(testToken))
	var ranks []float64
	b.http = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		query := body["query"].(map[string]any)
		if query["recordType"] != "CPLContainerRelationLiveByAssetDate" || body["resultsLimit"] != 4.0 {
			t.Fatalf("wrong membership query: %v", body)
		}
		var rank float64
		parent := false
		for _, raw := range query["filterBy"].([]any) {
			filter := raw.(map[string]any)
			value := filter["fieldValue"].(map[string]any)
			switch filter["fieldName"] {
			case "startRank":
				rank = value["value"].(float64)
			case "parentId":
				parent = value["value"] == "album-1"
			}
		}
		if !parent {
			t.Fatal("album filter missing")
		}
		ranks = append(ranks, rank)
		switch len(ranks) {
		case 1:
			// Two assets, one of them without a master record: still a full page of ranks.
			return response(`{"records":[{"recordName":"a1","recordType":"CPLAsset"},{"recordName":"m1","recordType":"CPLMaster"},{"recordName":"a2","recordType":"CPLAsset"}]}`), nil
		case 2:
			return response(`{"records":[{"recordName":"a3","recordType":"CPLAsset"},{"recordName":"m3","recordType":"CPLMaster"}]}`), nil
		default:
			return response(`{"records":[{"recordName":"stray","recordType":"CPLMaster"}]}`), nil
		}
	})}
	lib := &library{Area: "private", ZoneID: map[string]string{"zoneName": "PrimarySync"}}
	q := request{Session: testSession(t), Kind: "memberships", Library: lib, AlbumID: "album-1", Limit: 2}
	var complete bool
	for page := 0; page < 3; page++ {
		var next string
		_, next, complete = inventoryPage(t, b, q)
		if complete != (page == 2) {
			t.Fatalf("page %d completion wrong", page)
		}
		q.Cursor = next
	}
	if len(ranks) != 3 || ranks[0] != 0 || ranks[1] != 2 || ranks[2] != 3 {
		t.Fatalf("rank must advance by the asset records returned: %v", ranks)
	}
	if call(t, b, "/v1/inventory", request{Session: testSession(t), Kind: "memberships", Library: lib}).Code != 400 {
		t.Fatal("memberships without an album accepted")
	}
}

func TestSmartAlbumAssetsAreOnePhase(t *testing.T) {
	b := newBridge([]byte(testToken))
	calls := 0
	b.http = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		query := body["query"].(map[string]any)
		if query["recordType"] != "CPLAssetAndMasterInSmartAlbumByAssetDate" {
			t.Fatalf("wrong smart album query: %v", body)
		}
		album := ""
		for _, raw := range query["filterBy"].([]any) {
			filter := raw.(map[string]any)
			if filter["fieldName"] == "smartAlbum" {
				album = filter["fieldValue"].(map[string]any)["value"].(string)
			}
		}
		if album != "TIMELAPSE" {
			t.Fatalf("smart album filter missing: %v", body)
		}
		if calls == 1 {
			return response(`{"records":[{"recordName":"a1","recordType":"CPLAsset"},{"recordName":"m1","recordType":"CPLMaster"}]}`), nil
		}
		return response(`{"records":[]}`), nil
	})}
	lib := &library{Area: "private", ZoneID: map[string]string{"zoneName": "PrimarySync"}}
	q := request{Session: testSession(t), Kind: "assets", Library: lib, SmartAlbum: "TIMELAPSE", Limit: 10}
	_, next, complete := inventoryPage(t, b, q)
	if complete {
		t.Fatal("a page with assets must not end the album")
	}
	q.Cursor = next
	// No hidden phase follows: a smart album never lists Hidden photos.
	if _, _, complete = inventoryPage(t, b, q); !complete {
		t.Fatal("an empty page must end the smart album")
	}
	// The cursor is bound to its album, and only allowlisted albums on assets reach Apple.
	for _, bad := range []request{
		{Session: testSession(t), Kind: "assets", Library: lib, SmartAlbum: "SLOMO", Limit: 10, Cursor: next},
		{Session: testSession(t), Kind: "assets", Library: lib, Limit: 10, Cursor: next},
		{Session: testSession(t), Kind: "assets", Library: lib, SmartAlbum: "FAVORITE", Limit: 10},
		{Session: testSession(t), Kind: "assets", Library: lib, SmartAlbum: "timelapse", Limit: 10},
		{Session: testSession(t), Kind: "memberships", Library: lib, AlbumID: "x", SmartAlbum: "TIMELAPSE", Limit: 10},
	} {
		if w := call(t, b, "/v1/inventory", bad); w.Code != 400 {
			t.Fatalf("smart album request accepted: %+v → %d", bad.SmartAlbum, w.Code)
		}
	}
	if calls != 2 {
		t.Fatalf("rejected smart album requests reached Apple: %d calls", calls)
	}
	// The server discards smart album pages from a bridge that does not advertise them.
	if capabilities["smartAlbums"] != true {
		t.Fatal("smartAlbums capability missing")
	}
}

func TestLookupAnswersWhichRecordsAreGone(t *testing.T) {
	b := newBridge([]byte(testToken))
	calls := 0
	b.http = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		if !strings.HasSuffix(r.URL.Path, "/records/lookup") {
			t.Fatalf("lookup went to %s", r.URL.Path)
		}
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if keys := body["desiredKeys"].([]any); len(keys) != 1 || keys[0] != "isDeleted" {
			t.Fatalf("lookup must ask for isDeleted only: %v", body)
		}
		if calls == 2 {
			return response(`{"records":[{"recordName":"a1","serverErrorCode":"ZONE_BUSY"},{"recordName":"a2"}]}`), nil
		}
		// out of order, one answered twice, one unknown and one with no name: matched by name, never by position
		return response(`{"records":[{"recordName":"a2","serverErrorCode":"NOT_FOUND"},{"recordName":"zz"},{"serverErrorCode":"NOT_FOUND"},{"recordName":"a1","recordType":"CPLAsset","fields":{"isDeleted":{"value":0}}},{"recordName":"a2"}]}`), nil
	})}
	lib := &library{Area: "private", ZoneID: map[string]string{"zoneName": "PrimarySync"}}
	q := request{Session: testSession(t), Kind: "lookup", Library: lib, RecordIDs: []string{"a1", "a2"}}
	records, next, complete := inventoryPage(t, b, q)
	if len(records) != 2 || next != "" || !complete || !strings.Contains(string(records[0]), "NOT_FOUND") || !strings.Contains(string(records[1]), `"a1"`) {
		t.Fatalf("lookup page: %s, next %q, complete %v", records, next, complete)
	}
	if w := call(t, b, "/v1/inventory", q); w.Code != 429 {
		t.Fatalf("a throttled record must back off: %d", w.Code)
	}
	for _, bad := range []request{
		{Session: testSession(t), Kind: "lookup", Library: lib},
		{Session: testSession(t), Kind: "lookup", Library: lib, RecordIDs: []string{"a1", "a1"}},
		{Session: testSession(t), Kind: "lookup", Library: lib, RecordIDs: []string{""}},
		{Session: testSession(t), Kind: "assets", Library: lib, RecordIDs: []string{"a1"}},
	} {
		if w := call(t, b, "/v1/inventory", bad); w.Code != 400 {
			t.Fatalf("lookup request accepted: %+v → %d", bad.RecordIDs, w.Code)
		}
	}
	if calls != 2 || capabilities["lookup"] != true {
		t.Fatalf("rejected lookups reached Apple or capability missing: %d", calls)
	}
}

func TestCountsReadsTheLibraryTotals(t *testing.T) {
	b := newBridge([]byte(testToken))
	calls := 0
	answer := `{"batch":[{"records":[{"fields":{"itemCount":{"value":120}}}]},{"records":[{"fields":{"itemCount":{"value":20}}}]},{"records":[{"fields":{"itemCount":{"value":3}}}]}]}`
	b.http = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		if !strings.HasSuffix(r.URL.Path, "/private/internal/records/query/batch") {
			t.Fatalf("counts went to %s", r.URL.Path)
		}
		var body struct {
			Batch []struct {
				ZoneWide bool `json:"zoneWide"`
				Query    struct {
					RecordType string `json:"recordType"`
					FilterBy   struct {
						FieldValue struct {
							Value []string `json:"value"`
						} `json:"fieldValue"`
					} `json:"filterBy"`
				} `json:"query"`
			} `json:"batch"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		if len(body.Batch) != 3 {
			t.Fatalf("counts batch: %+v", body)
		}
		for i, query := range body.Batch {
			if !query.ZoneWide || query.Query.RecordType != "HyperionIndexCountLookup" || len(query.Query.FilterBy.FieldValue.Value) != 1 || query.Query.FilterBy.FieldValue.Value[0] != countIndexes[i] {
				t.Fatalf("count query %d: %+v", i, query)
			}
		}
		return response(answer), nil
	})}
	lib := &library{Area: "private", ZoneID: map[string]string{"zoneName": "PrimarySync"}}
	q := request{Session: testSession(t), Kind: "counts", Library: lib}
	w := call(t, b, "/v1/inventory", q)
	var out struct {
		Counts   map[string]int64 `json:"counts"`
		Complete bool             `json:"complete"`
	}
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &out) != nil || !out.Complete ||
		out.Counts["photos"] != 100 || out.Counts["videos"] != 20 || out.Counts["hidden"] != 3 {
		t.Fatalf("counts: %d %s", w.Code, w.Body.String())
	}
	// an index never filled has no record and counts 0, as rclone reads it
	answer = `{"batch":[{"records":[{"fields":{"itemCount":{"value":120}}}]},{"records":[]},{"records":[]}]}`
	if w := call(t, b, "/v1/inventory", q); w.Code != 200 || !strings.Contains(w.Body.String(), `"counts":{"hidden":0,"photos":120,"videos":0}`) {
		t.Fatalf("empty indexes: %d %s", w.Code, w.Body.String())
	}
	// a malformed answer is an upstream failure, never a guess; a throttled one backs off
	answer = `{"batch":[{"records":[{"fields":{"itemCount":{"value":120}}}]},{"records":[{"fields":{}}]},{"records":[]}]}`
	if w := call(t, b, "/v1/inventory", q); w.Code != 502 {
		t.Fatalf("a malformed count must fail: %d", w.Code)
	}
	for _, malformed := range []string{
		`{"batch":[null,{"records":[]},{"records":[]}]}`,
		`{"batch":[{},{"records":[]},{"records":[]}]}`,
		`{"batch":[{"records":[{"fields":{"itemCount":{"value":null}}}]},{"records":[]},{"records":[]}]}`,
		`{"batch":[{"records":[]},{"records":[]}]}`,
	} {
		answer = malformed
		if w := call(t, b, "/v1/inventory", q); w.Code != 502 {
			t.Fatalf("a malformed count must fail: %s → %d", malformed, w.Code)
		}
	}
	// a throttle on any index backs off, even after another index failed
	answer = `{"batch":[{"serverErrorCode":"INTERNAL_ERROR"},{"serverErrorCode":"THROTTLED"},{"records":[]}]}`
	if w := call(t, b, "/v1/inventory", q); w.Code != 429 {
		t.Fatalf("a throttled count must back off: %d", w.Code)
	}
	for _, bad := range []request{
		{Session: testSession(t), Kind: "counts"},
		{Session: testSession(t), Kind: "counts", Library: lib, Cursor: "x"},
		{Session: testSession(t), Kind: "counts", Library: lib, AlbumID: "x"},
		{Session: testSession(t), Kind: "counts", Library: lib, RecordIDs: []string{"a1"}},
	} {
		if w := call(t, b, "/v1/inventory", bad); w.Code != 400 {
			t.Fatalf("counts request accepted: %+v → %d", bad, w.Code)
		}
	}
	if calls != 8 || capabilities["counts"] != true {
		t.Fatalf("rejected counts reached Apple or capability missing: %d", calls)
	}
}

func TestCursorIsBoundToItsScope(t *testing.T) {
	b := newBridge([]byte(testToken))
	calls := 0
	b.http = &http.Client{Transport: transportFunc(func(*http.Request) (*http.Response, error) {
		calls++
		return response(`{"records":[{"recordName":"a1","recordType":"CPLAsset"}]}`), nil
	})}
	private := &library{Area: "private", ZoneID: map[string]string{"zoneName": "PrimarySync"}}
	shared := &library{Area: "shared", ZoneID: map[string]string{"zoneName": "SharedSync-1"}}
	_, next, _ := inventoryPage(t, b, request{Session: testSession(t), Kind: "assets", Library: private, Limit: 10})
	for _, q := range []request{
		{Session: testSession(t), Kind: "assets", Library: shared, Limit: 10, Cursor: next},
		{Session: testSession(t), Kind: "assets", Library: private, Limit: 20, Cursor: next},
		{Session: testSession(t), Kind: "memberships", Library: private, AlbumID: "x", Limit: 10, Cursor: next},
		{Session: testSession(t), Kind: "assets", Library: private, Limit: 10, Cursor: "not base64 json"},
	} {
		if w := call(t, b, "/v1/inventory", q); w.Code != 400 {
			t.Fatalf("cursor accepted outside its scope: %d %s", w.Code, w.Body)
		}
	}
	if calls != 1 {
		t.Fatal("a rejected cursor must not reach Apple")
	}
	if _, _, complete := inventoryPage(t, b, request{Session: testSession(t), Kind: "assets", Library: private, Limit: 10, Cursor: next}); complete {
		t.Fatal("a cursor in its own scope must continue")
	}
}

func TestAuthLimiterIsPerAccountWithGlobalCeiling(t *testing.T) {
	b := newBridge([]byte(testToken))
	now := time.Unix(1_700_000_000, 0)
	b.now = func() time.Time { return now }
	alice, bob := accountKey("Alice@Example.com "), accountKey("bob@example.com")
	if alice != accountKey("alice@example.com") {
		t.Fatal("account key must not depend on case or whitespace")
	}
	for i := 0; i < authAccountLimit; i++ {
		if !b.allowAuth(alice, true) {
			t.Fatalf("login %d refused early", i)
		}
	}
	if b.allowAuth(alice, true) {
		t.Fatal("account limit not enforced")
	}
	if !b.allowAuth(alice, false) || !b.allowAuth(bob, true) {
		t.Fatal("one account's logins must not throttle its validation or another account")
	}
	now = now.Add(authWindow + time.Second)
	if !b.allowAuth(alice, true) {
		t.Fatal("window did not slide")
	}
	if len(b.attempts) != 1 {
		t.Fatalf("stale accounts must be forgotten: %d", len(b.attempts))
	}
	for len(b.global) < authGlobalLimit {
		if !b.allowAuth(accountKey(strconv.Itoa(len(b.global))+"@example.com"), false) {
			t.Fatal("global ceiling reached early")
		}
	}
	if b.allowAuth(bob, false) || b.allowAuth(bob, true) {
		t.Fatal("global ceiling not enforced")
	}
	// Over HTTP: a throttled account's login is refused before any Apple traffic, with the stable code.
	b = newBridge([]byte(testToken))
	for i := 0; i < authAccountLimit; i++ {
		b.allowAuth(accountKey("carol@example.com"), true)
	}
	w := call(t, b, "/v1/auth", request{Action: "login", AppleID: "Carol@example.com", Password: "secret"})
	if w.Code != 429 || !strings.Contains(w.Body.String(), `"code":"rate_limited"`) {
		t.Fatalf("throttled login not refused: %d %s", w.Code, w.Body)
	}
	if call(t, b, "/v1/auth", request{Action: "validate", Session: testSession(t), Code: "123456"}).Code != 400 {
		t.Fatal("malformed validate accepted")
	}
}

func TestConnectedStateMachine(t *testing.T) {
	b := newBridge([]byte(testToken))
	fresh := func(status string, pcs bool) *envelope {
		e, err := restore(testSession(t))
		if err != nil {
			t.Fatal(err)
		}
		ws := e.Upstream.AccountInfo.Webservices[api.WsPhotos]
		ws.Status = status
		ws.PcsRequired = pcs
		return e
	}
	if err := b.connectedState(context.Background(), fresh("inactive", false)); err == nil {
		t.Fatal("inactive photos service accepted")
	}
	e := fresh("active", false)
	if err := b.connectedState(context.Background(), e); err != nil || e.State != "connected" {
		t.Fatal("active service without PCS requirement must connect")
	}
	e = fresh("active", true)
	if err := b.connectedState(context.Background(), e); err != nil || e.State != "awaiting-device-approval" {
		t.Fatal("PCS required without PCS cookies must await approval")
	}
	past, future := time.Now().Add(-time.Hour), time.Now().Add(time.Hour)
	e.Upstream.Cookies = []*http.Cookie{{Name: "X-APPLE-WEBAUTH-PCS-Photos", Value: "p", Expires: past}, {Name: "X-APPLE-WEBAUTH-PCS-Sharing", Value: "s"}}
	if hasPCS(e.Upstream) {
		t.Fatal("expired PCS cookie counted")
	}
	e.Upstream.Cookies[0].Expires = future
	if err := b.connectedState(context.Background(), e); err != nil || e.State != "connected" {
		t.Fatal("live PCS cookies must connect")
	}
	// A 2FA session that lost its state cannot take a code, and a code is six digits.
	e.State = "connected"
	raw, _ := json.Marshal(e)
	if call(t, b, "/v1/auth", request{Action: "two-factor", Session: raw, Code: "123456"}).Code != 400 {
		t.Fatal("two-factor accepted outside awaiting-2fa")
	}
	e.State = "awaiting-2fa"
	raw, _ = json.Marshal(e)
	for _, code := range []string{"12345", "12345a", ""} {
		if call(t, b, "/v1/auth", request{Action: "two-factor", Session: raw, Code: code}).Code != 400 {
			t.Fatalf("code %q accepted", code)
		}
	}
	if call(t, b, "/v1/auth", request{Action: "device-approval", Session: raw}).Code != 400 {
		t.Fatal("device approval accepted while awaiting 2FA")
	}
}

func TestMergeCookiesDropsExpiredAndRestorePrunes(t *testing.T) {
	s := api.NewSession()
	past, future := time.Now().Add(-time.Hour), time.Now().Add(time.Hour)
	s.Cookies = []*http.Cookie{{Name: "keep", Value: "1"}, {Name: "rotate", Value: "old"}, {Name: "gone", Value: "x"}, {Name: "dead", Value: "y"}}
	mergeCookies(s, []*http.Cookie{{Name: "rotate", Value: "new", Expires: future}, {Name: "gone", Value: "still-set", Expires: past}, {Name: "dead", Value: "", MaxAge: -1}})
	names := map[string]string{}
	for _, c := range s.Cookies {
		names[c.Name] = c.Value
	}
	if len(names) != 2 || names["keep"] != "1" || names["rotate"] != "new" {
		t.Fatalf("expired or deleted cookies kept: %v", names)
	}
	e, err := restore(testSession(t))
	if err != nil {
		t.Fatal(err)
	}
	e.Upstream.Cookies = []*http.Cookie{{Name: "live", Value: "1", Expires: future}, {Name: "stale", Value: "1", Expires: past}}
	raw, _ := json.Marshal(e)
	if e, err = restore(raw); err != nil || len(e.Upstream.Cookies) != 1 || e.Upstream.Cookies[0].Name != "live" {
		t.Fatal("restore must drop date-expired cookies")
	}
}

type failingBody struct {
	io.Reader
	after int
	read  int
}

func (f *failingBody) Read(p []byte) (int, error) {
	if f.read >= f.after {
		return 0, io.ErrUnexpectedEOF
	}
	if len(p) > f.after-f.read {
		p = p[:f.after-f.read]
	}
	n, err := f.Reader.Read(p)
	f.read += n
	return n, err
}
func (*failingBody) Close() error { return nil }

func downloadTransport(t *testing.T, content string, serve func(call int, r *http.Request) *http.Response) *http.Client {
	t.Helper()
	fetches := 0
	return &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		if strings.HasSuffix(r.URL.Path, "/records/lookup") {
			fetches = 0
			return response(`{"records":[{"recordName":"master-1","fields":{"resOriginalRes":{"value":{"downloadURL":"https://asset.icloud-content.com/fresh","size":` + strconv.Itoa(len(content)) + `,"fileChecksum":"abc"}}}}]}`), nil
		}
		if r.Header.Get("Cookie") != "" {
			t.Fatal("session cookies forwarded to a signed URL")
		}
		fetches++
		return serve(fetches, r), nil
	})}
}

func downloadRequest(t *testing.T, rangeHeader string) *http.Request {
	t.Helper()
	q := request{Session: testSession(t), Library: &library{Area: "private", ZoneID: map[string]string{"zoneName": "PrimarySync"}}, RecordID: "master-1", ResourceKey: "resOriginalRes"}
	raw, _ := json.Marshal(q)
	req := httptest.NewRequest(http.MethodPost, "/v1/download", bytes.NewReader(raw))
	req.Header.Set("Authorization", "Bearer "+testToken)
	if rangeHeader != "" {
		req.Header.Set("Range", rangeHeader)
	}
	return req
}

func rangedResponse(content string, r *http.Request) *http.Response {
	start, end, _, err := parseRange(r.Header.Get("Range"), int64(len(content)))
	if err != nil {
		panic(err)
	}
	resp := response(content[start : end+1])
	if r.Header.Get("Range") != "" {
		resp.StatusCode = http.StatusPartialContent
		resp.Header.Set("Content-Range", "bytes "+strconv.FormatInt(start, 10)+"-"+strconv.FormatInt(end, 10)+"/"+strconv.Itoa(len(content)))
	}
	return resp
}

func TestDownloadHonoursClientRange(t *testing.T) {
	const content = "0123456789"
	b := newBridge([]byte(testToken))
	var upstreamRanges []string
	b.http = downloadTransport(t, content, func(_ int, r *http.Request) *http.Response {
		upstreamRanges = append(upstreamRanges, r.Header.Get("Range"))
		return rangedResponse(content, r)
	})
	w := httptest.NewRecorder()
	b.ServeHTTP(w, downloadRequest(t, "bytes=4-"))
	if w.Code != 206 || w.Body.String() != "456789" || w.Header().Get("Content-Range") != "bytes 4-9/10" || w.Header().Get("Content-Length") != "6" || w.Header().Get("X-ICloud-Resource-Size") != "10" || w.Header().Get("Accept-Ranges") != "bytes" || w.Header().Get("X-ICloud-Upstream-Ranges") != "bytes" {
		t.Fatalf("open range wrong: %d %q %v", w.Code, w.Body, w.Header())
	}
	w = httptest.NewRecorder()
	b.ServeHTTP(w, downloadRequest(t, "bytes=2-3"))
	if w.Code != 206 || w.Body.String() != "23" || w.Header().Get("Content-Range") != "bytes 2-3/10" {
		t.Fatalf("closed range wrong: %d %q", w.Code, w.Body)
	}
	if strings.Join(upstreamRanges, ",") != "bytes=4-9,bytes=2-3" {
		t.Fatalf("ranges not forwarded to Apple: %v", upstreamRanges)
	}
	for header, status := range map[string]int{"bytes=10-": 416, "bytes=0-1,4-5": 400, "bytes=-5": 400, "bytes=5-2": 400, "items=1-2": 400} {
		w = httptest.NewRecorder()
		b.ServeHTTP(w, downloadRequest(t, header))
		if w.Code != status {
			t.Fatalf("%s: expected %d, got %d %s", header, status, w.Code, w.Body)
		}
	}
	// A server that ignores the Range header is read from the start and skipped to the offset.
	b.http = downloadTransport(t, content, func(_ int, r *http.Request) *http.Response { return response(content) })
	w = httptest.NewRecorder()
	b.ServeHTTP(w, downloadRequest(t, "bytes=7-"))
	if w.Code != 206 || w.Body.String() != "789" || w.Header().Get("X-ICloud-Upstream-Ranges") != "none" {
		t.Fatalf("fallback skip wrong: %d %q %q", w.Code, w.Body, w.Header().Get("X-ICloud-Upstream-Ranges"))
	}
}

func TestDownloadResumesAcrossManyProgressingBreaks(t *testing.T) {
	const content = "0123456789abcdef"
	b := newBridge([]byte(testToken))
	opens := 0
	b.http = downloadTransport(t, content, func(_ int, r *http.Request) *http.Response {
		opens++
		resp := rangedResponse(content, r)
		body, _ := io.ReadAll(resp.Body)
		if len(body) > 2 {
			resp.Body = &failingBody{Reader: bytes.NewReader(body), after: 2}
		} else {
			resp.Body = io.NopCloser(bytes.NewReader(body))
		}
		return resp
	})
	w := httptest.NewRecorder()
	b.ServeHTTP(w, downloadRequest(t, ""))
	if w.Code != 200 || w.Body.String() != content {
		t.Fatalf("multi-break download wrong: %d %q", w.Code, w.Body)
	}
	if opens != 8 {
		t.Fatalf("expected 8 opens across 2-byte segments, got %d", opens)
	}
}

func TestDownloadInitialZeroByteBodyGetsFullReopenAllowance(t *testing.T) {
	const content = "abcdef"
	b := newBridge([]byte(testToken))
	opens := 0
	b.http = downloadTransport(t, content, func(_ int, r *http.Request) *http.Response {
		opens++
		if opens == 1+downloadReopenLimit {
			return rangedResponse(content, r)
		}
		resp := response(content)
		resp.ContentLength = -1
		resp.Body = &failingBody{Reader: strings.NewReader(content), after: 0}
		return resp
	})
	w := httptest.NewRecorder()
	b.ServeHTTP(w, downloadRequest(t, ""))
	if w.Code != 200 || w.Body.String() != content || opens != 1+downloadReopenLimit {
		t.Fatalf("expected fourth reopen to succeed after initial 0-byte break: %d %q opens=%d", w.Code, w.Body, opens)
	}
}

func TestRateLimitSanitizedRetryAfterAndStatsEndpoint(t *testing.T) {
	b := newBridge([]byte(testToken))
	baseNow := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)
	b.now = func() time.Time { return baseNow }
	// HTTP 429 with Retry-After seconds header is parsed and clamped.
	b.http = downloadTransport(t, "abc", func(_ int, r *http.Request) *http.Response {
		resp := response("")
		resp.StatusCode = http.StatusTooManyRequests
		resp.Header.Set("Retry-After", "45")
		return resp
	})
	w := httptest.NewRecorder()
	b.ServeHTTP(w, downloadRequest(t, ""))
	if w.Code != 429 || w.Header().Get("Retry-After") != "45" {
		t.Fatalf("expected 429 with Retry-After 45, got %d header=%q body=%s", w.Code, w.Header().Get("Retry-After"), w.Body)
	}
	var errOut struct {
		Error struct {
			Code              string `json:"code"`
			RetryAfterSeconds int    `json:"retryAfterSeconds"`
		} `json:"error"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &errOut); err != nil || errOut.Error.Code != "rate_limited" || errOut.Error.RetryAfterSeconds != 45 {
		t.Fatalf("unexpected rate_limited JSON: %v %+v", err, errOut)
	}
	// Oversized Retry-After is clamped to maxRetryAfterSeconds (3600).
	if got := parseRetryAfter("99999", baseNow); got != maxRetryAfterSeconds {
		t.Fatalf("expected clamp to %d, got %d", maxRetryAfterSeconds, got)
	}
	// HTTP-date Retry-After parses cleanly.
	if got := parseRetryAfter(baseNow.Add(90*time.Second).Format(http.TimeFormat), baseNow); got != 90 {
		t.Fatalf("expected 90s from HTTP date, got %d", got)
	}
	// Garbage Retry-After yields 0 (omitted).
	if got := parseRetryAfter("not-a-date-or-number", baseNow); got != 0 {
		t.Fatalf("expected 0 for garbage header, got %d", got)
	}
	// CloudKit JSON retryAfter field on THROTTLED is forwarded.
	b.urlCache = newDownloadURLCache(urlCacheMaxEntries)
	b.http = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		return response(`{"records":[{"recordName":"master-1","serverErrorCode":"THROTTLED","retryAfter":120}]}`), nil
	})}
	w = httptest.NewRecorder()
	b.ServeHTTP(w, downloadRequest(t, ""))
	errOut.Error.RetryAfterSeconds = 0
	if err := json.Unmarshal(w.Body.Bytes(), &errOut); err != nil || w.Code != 429 || errOut.Error.RetryAfterSeconds != 120 {
		t.Fatalf("expected CloudKit retryAfter 120, got %d %+v", w.Code, errOut)
	}
	// GET /v1/stats requires bearer auth and reports PII-free atomic counters.
	unauth := httptest.NewRecorder()
	b.ServeHTTP(unauth, httptest.NewRequest(http.MethodGet, "/v1/stats", nil))
	if unauth.Code != 401 {
		t.Fatalf("expected 401 for unauthenticated /v1/stats, got %d", unauth.Code)
	}
	statsReq := httptest.NewRequest(http.MethodGet, "/v1/stats", nil)
	statsReq.Header.Set("Authorization", "Bearer "+testToken)
	statsW := httptest.NewRecorder()
	b.ServeHTTP(statsW, statsReq)
	var statsOut struct {
		Version int              `json:"version"`
		Stats   map[string]int64 `json:"stats"`
	}
	if err := json.Unmarshal(statsW.Body.Bytes(), &statsOut); err != nil || statsW.Code != 200 || statsOut.Version != 1 {
		t.Fatalf("unexpected /v1/stats response: %d %s", statsW.Code, statsW.Body)
	}
	if statsOut.Stats["rateLimits"] < 2 {
		t.Fatalf("expected rateLimits >= 2, got %+v", statsOut.Stats)
	}
	// envDuration clamps cleanly and ignores malformed input.
	t.Setenv("ICLOUD_BRIDGE_TEST_DUR", "5m")
	if got := envDuration("ICLOUD_BRIDGE_TEST_DUR", time.Minute, 10*time.Second, 3*time.Minute); got != 3*time.Minute {
		t.Fatalf("expected clamped 3m, got %s", got)
	}
	t.Setenv("ICLOUD_BRIDGE_TEST_DUR", "bogus")
	if got := envDuration("ICLOUD_BRIDGE_TEST_DUR", time.Minute, 10*time.Second, 3*time.Minute); got != time.Minute {
		t.Fatalf("expected fallback 1m, got %s", got)
	}
}

func TestDownloadRefreshesExpiredSignedURLOnReopen(t *testing.T) {
	const content = "abcdefghij"
	b := newBridge([]byte(testToken))
	lookups := 0
	var paths []string
	b.http = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		if strings.HasSuffix(r.URL.Path, "/records/lookup") {
			lookups++
			url := "https://asset.icloud-content.com/signed-" + strconv.Itoa(lookups)
			return response(`{"records":[{"recordName":"master-1","fields":{"resOriginalRes":{"value":{"downloadURL":"` + url + `","size":10,"fileChecksum":"abc"}}}}]}`), nil
		}
		paths = append(paths, r.URL.Path+"|"+r.Header.Get("Range"))
		if r.URL.Path == "/signed-1" && r.Header.Get("Range") == "" {
			resp := response(content)
			resp.Body = &failingBody{Reader: strings.NewReader(content), after: 4}
			return resp, nil
		}
		if r.URL.Path == "/signed-1" {
			resp := response("")
			resp.StatusCode = http.StatusGone
			return resp, nil
		}
		return rangedResponse(content, r), nil
	})}
	w := httptest.NewRecorder()
	b.ServeHTTP(w, downloadRequest(t, ""))
	if w.Code != 200 || w.Body.String() != content {
		t.Fatalf("URL refresh reopen failed: %d %q", w.Code, w.Body)
	}
	if lookups != 2 {
		t.Fatalf("expected 2 lookups (initial + expired refresh), got %d", lookups)
	}
	if strings.Join(paths, ",") != "/signed-1|,/signed-1|bytes=4-9,/signed-2|bytes=4-9" {
		t.Fatalf("unexpected upstream request sequence: %v", paths)
	}
}

func TestDownloadAbortsRefreshWhenResourceChangedMidStream(t *testing.T) {
	const content = "abcdefghij"
	b := newBridge([]byte(testToken))
	lookups := 0
	b.http = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		if strings.HasSuffix(r.URL.Path, "/records/lookup") {
			lookups++
			checksum := "abc"
			if lookups > 1 {
				checksum = "different"
			}
			url := "https://asset.icloud-content.com/signed-" + strconv.Itoa(lookups)
			return response(`{"records":[{"recordName":"master-1","fields":{"resOriginalRes":{"value":{"downloadURL":"` + url + `","size":10,"fileChecksum":"` + checksum + `"}}}}]}`), nil
		}
		if r.URL.Path == "/signed-1" && r.Header.Get("Range") == "" {
			resp := response(content)
			resp.Body = &failingBody{Reader: strings.NewReader(content), after: 4}
			return resp, nil
		}
		resp := response("")
		resp.StatusCode = http.StatusForbidden
		return resp, nil
	})}
	w := abortsHandler(t, b, downloadRequest(t, ""))
	if w.Body.String() != "abcd" || lookups != 2 {
		t.Fatalf("expected abort after changed fingerprint: %q lookups=%d", w.Body, lookups)
	}
}

func TestDownloadResumesAfterUpstreamBreak(t *testing.T) {
	const content = "abcdefghij"
	b := newBridge([]byte(testToken))
	var upstreamRanges []string
	b.http = downloadTransport(t, content, func(call int, r *http.Request) *http.Response {
		upstreamRanges = append(upstreamRanges, r.Header.Get("Range"))
		if call == 1 {
			resp := response(content)
			resp.Body = &failingBody{Reader: strings.NewReader(content), after: 4}
			return resp
		}
		return rangedResponse(content, r)
	})
	w := httptest.NewRecorder()
	b.ServeHTTP(w, downloadRequest(t, ""))
	if w.Code != 200 || w.Body.String() != content || w.Header().Get("Content-Length") != "10" {
		t.Fatalf("resumed download wrong: %d %q", w.Code, w.Body)
	}
	if strings.Join(upstreamRanges, ",") != ",bytes=4-9" {
		t.Fatalf("resume must continue from the first byte not yet delivered: %v", upstreamRanges)
	}
}

func abortsHandler(t *testing.T, b *bridge, req *http.Request) (w *httptest.ResponseRecorder) {
	t.Helper()
	w = httptest.NewRecorder()
	defer func() {
		if recovered := recover(); recovered != http.ErrAbortHandler {
			t.Fatalf("expected the stream to be aborted, got %v", recovered)
		}
	}()
	b.ServeHTTP(w, req)
	t.Fatal("truncated stream completed")
	return w
}

func TestDownloadTruncatedUpstreamAbortsTheStream(t *testing.T) {
	const content = "abcdef"
	b := newBridge([]byte(testToken))
	opens := 0
	b.http = downloadTransport(t, content, func(_ int, r *http.Request) *http.Response {
		opens++
		resp := response(content)
		resp.ContentLength = -1
		resp.Body = &failingBody{Reader: strings.NewReader(content), after: 3}
		return resp
	})
	w := abortsHandler(t, b, downloadRequest(t, ""))
	if w.Body.String() != "abc" || opens != 1+downloadReopenLimit {
		t.Fatalf("partial bytes %q after %d opens", w.Body, opens)
	}
	// A length that disagrees with the record is refused before any byte is written.
	b.http = downloadTransport(t, content, func(_ int, r *http.Request) *http.Response {
		resp := response("abc")
		return resp
	})
	w = httptest.NewRecorder()
	b.ServeHTTP(w, downloadRequest(t, ""))
	if w.Code != 502 {
		t.Fatalf("mismatched length accepted: %d", w.Code)
	}
}

func TestDownloadFailedReopenAbortsWithoutNilBody(t *testing.T) {
	const content = "abcdef"
	b := newBridge([]byte(testToken))
	opens := 0
	b.http = downloadTransport(t, content, func(call int, r *http.Request) *http.Response {
		opens++
		if call > 1 {
			// The resume is refused: openResource answers an error and no body.
			resp := response("")
			resp.StatusCode = http.StatusServiceUnavailable
			return resp
		}
		resp := response(content)
		resp.Body = &failingBody{Reader: strings.NewReader(content), after: 3}
		return resp
	})
	// abortsHandler fails on any panic other than http.ErrAbortHandler, including the nil-pointer
	// dereference a deferred Close on a nil body would raise.
	w := abortsHandler(t, b, downloadRequest(t, ""))
	if w.Body.String() != "abc" || opens != 2 {
		t.Fatalf("partial bytes %q after %d opens", w.Body, opens)
	}
}

func TestDownloadSkipToOffsetResetsIdleTimer(t *testing.T) {
	const content = "0123456789"
	previous := downloadIdleTimeout
	downloadIdleTimeout = 100 * time.Millisecond
	defer func() { downloadIdleTimeout = previous }()
	b := newBridge([]byte(testToken))
	// Apple ignores the Range header and the whole body trickles in slower than one idle timeout.
	b.http = downloadTransport(t, content, func(_ int, r *http.Request) *http.Response {
		resp := response(content)
		resp.Body = &tricklingBody{ctx: r.Context(), data: content, delay: 25 * time.Millisecond}
		return resp
	})
	w := httptest.NewRecorder()
	b.ServeHTTP(w, downloadRequest(t, "bytes=8-"))
	if w.Code != 206 || w.Body.String() != "89" {
		t.Fatalf("skip to the resume offset was cut short by the idle timer: %d %q", w.Code, w.Body)
	}
}

// tricklingBody yields one byte per delay and, like a real connection, fails once the request
// context is cancelled.
type tricklingBody struct {
	ctx   context.Context
	data  string
	delay time.Duration
}

func (b *tricklingBody) Read(p []byte) (int, error) {
	if len(b.data) == 0 {
		return 0, io.EOF
	}
	select {
	case <-b.ctx.Done():
		return 0, b.ctx.Err()
	case <-time.After(b.delay):
	}
	p[0] = b.data[0]
	b.data = b.data[1:]
	return 1, nil
}
func (*tricklingBody) Close() error { return nil }

func TestDownloadAbandonsAStalledTransfer(t *testing.T) {
	const content = "abcdef"
	previous := downloadIdleTimeout
	downloadIdleTimeout = 50 * time.Millisecond
	defer func() { downloadIdleTimeout = previous }()
	b := newBridge([]byte(testToken))
	b.http = downloadTransport(t, content, func(_ int, r *http.Request) *http.Response {
		resp := response(content)
		resp.Body = stalledBody{ctx: r.Context()}
		return resp
	})
	started := time.Now()
	abortsHandler(t, b, downloadRequest(t, ""))
	if elapsed := time.Since(started); elapsed > 5*time.Second {
		t.Fatalf("stalled transfer held the handler for %s", elapsed)
	}
}

type stalledBody struct{ ctx context.Context }

func (s stalledBody) Read([]byte) (int, error) {
	<-s.ctx.Done()
	return 0, s.ctx.Err()
}
func (stalledBody) Close() error { return nil }

// A download that outlasts the server's request read timeout must still complete: the timeout bounds
// reading the request, not the transfer. Served through a real http.Server, since a recorder has no deadlines.
func TestDownloadOutlastsTheRequestReadTimeout(t *testing.T) {
	const content = "abcdef"
	b := newBridge([]byte(testToken))
	b.http = downloadTransport(t, content, func(_ int, r *http.Request) *http.Response {
		resp := response(content)
		resp.Body = &tricklingBody{ctx: r.Context(), data: content, delay: 100 * time.Millisecond}
		return resp
	})
	server := httptest.NewUnstartedServer(b)
	server.Config.ReadTimeout = 200 * time.Millisecond
	server.Start()
	defer server.Close()
	in := downloadRequest(t, "")
	req, _ := http.NewRequest(http.MethodPost, server.URL+"/v1/download", in.Body)
	req.Header = in.Header
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	got, err := io.ReadAll(resp.Body)
	if err != nil || string(got) != content {
		t.Fatalf("download cut off by the read timeout: %q %v", got, err)
	}
}

func downloadFailure(t *testing.T, lookup string, serve func(call int, r *http.Request) *http.Response) (int, string, string) {
	t.Helper()
	previous, previousDelay := diagnostics, openRetryDelay
	var lines bytes.Buffer
	diagnostics, openRetryDelay = &lines, time.Millisecond
	defer func() { diagnostics, openRetryDelay = previous, previousDelay }()
	b := newBridge([]byte(testToken))
	fetches := 0
	b.http = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		if strings.HasSuffix(r.URL.Path, "/records/lookup") {
			return response(lookup), nil
		}
		fetches++
		return serve(fetches, r), nil
	})}
	w := httptest.NewRecorder()
	b.ServeHTTP(w, downloadRequest(t, ""))
	var result struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &result)
	if w.Code == 200 {
		return w.Code, w.Body.String(), lines.String()
	}
	return w.Code, result.Error.Code, lines.String()
}

// One photo Apple no longer has is that photo's answer, told apart from Apple or the bridge being down.
func TestDownloadTellsAMissingResourceFromAnOutage(t *testing.T) {
	const good = `{"records":[{"recordName":"master-1","fields":{"resOriginalRes":{"value":{"downloadURL":"https://asset.icloud-content.com/fresh","size":3}}}}]}`
	never := func(int, *http.Request) *http.Response { t.Fatal("opened a resource that was not offered"); return nil }
	for _, tc := range []struct {
		name, lookup string
		status       int
		code, why    string
	}{
		{"record gone", `{"records":[{"recordName":"master-1","serverErrorCode":"NOT_FOUND","reason":"SECRET"}]}`, 404, "resource_unavailable", "record_not_found"},
		{"no such file on the record", `{"records":[{"recordName":"master-1","fields":{}}]}`, 404, "resource_unavailable", "resource_field_missing"},
		{"no download address", `{"records":[{"recordName":"master-1","fields":{"resOriginalRes":{"value":{"size":3}}}}]}`, 404, "resource_unavailable", "download_url_missing"},
		{"record throttled", `{"records":[{"recordName":"master-1","serverErrorCode":"THROTTLED"}]}`, 429, "rate_limited", ""},
		{"record error", `{"records":[{"recordName":"master-1","serverErrorCode":"INTERNAL_ERROR"}]}`, 502, "upstream_error", "record_error"},
		{"address off Apple", `{"records":[{"recordName":"master-1","fields":{"resOriginalRes":{"value":{"downloadURL":"https://example.com/SECRET","size":3}}}}]}`, 502, "upstream_error", "download_url_refused"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			status, code, lines := downloadFailure(t, tc.lookup, never)
			if status != tc.status || code != tc.code || !strings.Contains(lines, "code="+tc.code+" why="+tc.why) || strings.Contains(lines, "SECRET") {
				t.Fatalf("got %d %s, diagnostics %q", status, code, lines)
			}
		})
	}
	t.Run("content host throttled", func(t *testing.T) {
		status, code, lines := downloadFailure(t, good, func(int, *http.Request) *http.Response {
			resp := response("")
			resp.StatusCode = http.StatusTooManyRequests
			return resp
		})
		if status != 429 || code != "rate_limited" || !strings.Contains(lines, "why=open_status_429") {
			t.Fatalf("got %d %s, diagnostics %q", status, code, lines)
		}
	})
	t.Run("a first open that fails once is tried again", func(t *testing.T) {
		status, body, _ := downloadFailure(t, good, func(call int, _ *http.Request) *http.Response {
			if call == 1 {
				resp := response("")
				resp.StatusCode = http.StatusServiceUnavailable
				return resp
			}
			return response("abc")
		})
		if status != 200 || body != "abc" {
			t.Fatalf("got %d %q", status, body)
		}
	})
	t.Run("a first open that keeps failing says where", func(t *testing.T) {
		status, code, lines := downloadFailure(t, good, func(int, *http.Request) *http.Response {
			resp := response("")
			resp.StatusCode = http.StatusServiceUnavailable
			return resp
		})
		if status != 502 || code != "upstream_error" || !strings.Contains(lines, "why=open_status_503") {
			t.Fatalf("got %d %s, diagnostics %q", status, code, lines)
		}
	})
}

func TestAssetsInventoryExposesInitialChangeCursor(t *testing.T) {
	b := newBridge([]byte(testToken))
	var forwardedToken string
	b.http = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/records/query"):
			return response(`{"records":[{"recordName":"a1","recordType":"CPLAsset"}],"syncToken":"initial-zone-token"}`), nil
		case strings.HasSuffix(r.URL.Path, "/changes/zone"):
			var body struct {
				Zones []struct {
					SyncToken string `json:"syncToken"`
				} `json:"zones"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Fatal(err)
			}
			if len(body.Zones) == 1 {
				forwardedToken = body.Zones[0].SyncToken
			}
			return response(`{"zones":[{"records":[],"syncToken":"next-zone-token","moreComing":false}]}`), nil
		default:
			t.Fatalf("unexpected path: %s", r.URL.Path)
			return nil, nil
		}
	})}
	lib := &library{Area: "private", ZoneID: map[string]string{"zoneName": "PrimarySync"}}
	w := call(t, b, "/v1/inventory", request{Session: testSession(t), Kind: "assets", Library: lib, Limit: 100})
	if w.Code != 200 {
		t.Fatalf("assets failed: %d %s", w.Code, w.Body)
	}
	var out struct {
		ChangeCursor string `json:"changeCursor"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil || out.ChangeCursor == "" {
		t.Fatalf("missing changeCursor: %v %s", err, w.Body)
	}
	w2 := call(t, b, "/v1/inventory", request{Session: testSession(t), Kind: "changes", Library: lib, Limit: 100, Cursor: out.ChangeCursor})
	if w2.Code != 200 {
		t.Fatalf("changes with changeCursor failed: %d %s", w2.Code, w2.Body)
	}
	if forwardedToken != "initial-zone-token" {
		t.Fatalf("expected initial-zone-token forwarded to changes/zone, got %q", forwardedToken)
	}
}

// Apple refuses some first signin/init requests with -900007 and takes a second one that carries the refusal's
// scnt and session id and a new SRP key, as a browser sends.
func TestSignInSendsARefusedFirstInitOnceMore(t *testing.T) {
	const refusal = `{"iteration":0,"serviceErrors":[{"code":"-900007","suppressDismissal":false}]}`
	const accepted = `{"iteration":1000,"salt":"c2FsdHNhbHRzYWx0c2FsdA==","protocol":"s2k","b":"BQ==","c":"challenge"}`
	const locked = `{"serviceErrors":[{"code":"-20209","message":"This Apple Account has been locked."}]}`
	type answer struct {
		status int
		body   string
	}
	for name, test := range map[string]struct {
		answers  []answer
		complete answer
		ok       bool
		why      string
	}{
		"accepted at once":       {[]answer{{200, accepted}}, answer{409, "{}"}, true, ""},
		"refused, then accepted": {[]answer{{400, refusal}, {200, accepted}}, answer{409, "{}"}, true, ""},
		"refused twice":          {[]answer{{400, refusal}, {400, refusal}}, answer{}, false, "signin_init_900007"},
		"another code":           {[]answer{{400, `{"serviceErrors":[{"code":"-24000"}]}`}}, answer{}, false, "signin_init"},
		"another status":         {[]answer{{503, "<html>-900007</html>"}}, answer{}, false, "signin_init"},
		"wrong password":         {[]answer{{200, accepted}}, answer{403, `{"serviceErrors":[{"code":"-20101"}]}`}, false, "signin_complete"},
		"locked account":         {[]answer{{200, accepted}}, answer{403, locked}, false, "account_locked"},
		"locked account, as 200": {[]answer{{200, accepted}}, answer{200, locked}, false, "account_locked"},
	} {
		t.Run(name, func(t *testing.T) {
			var paths, keys []string
			var retry http.Header
			s := api.NewSession()
			s.ClientID = appleClientID
			sessionClient(s).Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
				paths = append(paths, r.URL.Path)
				a, h := answer{200, "{}"}, http.Header{"Scnt": {"scnt-start"}, "X-Apple-Id-Session-Id": {"session-start"}}
				switch {
				case strings.HasSuffix(r.URL.Path, "/signin/init"):
					if len(keys) == len(test.answers) {
						t.Fatal("signin/init sent too often")
					}
					var body struct {
						A string `json:"a"`
					}
					if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
						t.Fatal(err)
					}
					a, h = test.answers[len(keys)], http.Header{"Scnt": {"scnt-init"}, "X-Apple-Id-Session-Id": {"session-init"}}
					keys, retry = append(keys, body.A), r.Header
				case strings.HasSuffix(r.URL.Path, "/signin/complete"):
					a = test.complete
				}
				return &http.Response{StatusCode: a.status, Status: http.StatusText(a.status), Header: h, Body: io.NopCloser(strings.NewReader(a.body)), Request: r}, nil
			})
			err := signIn(context.Background(), s, "test@example.com", "password")
			if (err == nil) != test.ok {
				t.Fatalf("sign-in error: %v", err)
			}
			if why := signInStage(err); why != test.why {
				t.Fatalf("stage %q, want %q", why, test.why)
			}
			if len(keys) != len(test.answers) {
				t.Fatalf("sent signin/init %d times, want %d", len(keys), len(test.answers))
			}
			if len(keys) == 2 {
				if keys[0] == keys[1] {
					t.Error("the second signin/init reused the SRP key")
				}
				if retry.Get("scnt") != "scnt-init" || retry.Get("X-Apple-ID-Session-Id") != "session-init" {
					t.Errorf("the second signin/init does not continue the refusal: %v", retry)
				}
			}
			if count := strings.Count(strings.Join(paths, " "), "/federate"); count != 1 {
				t.Errorf("federate sent %d times", count)
			}
		})
	}
}

func TestSMSTwoFactorFallbackFlow(t *testing.T) {
	b := newBridge([]byte(testToken))
	var requestedPhoneID int
	var verifiedCode string
	b.authTransport = transportFunc(func(r *http.Request) (*http.Response, error) {
		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/appleauth/auth"):
			return response(`{"trustedPhoneNumbers":[{"id":1,"numberWithDialCode":"+1 (555) 010-2342","pushMode":"sms"},{"id":2,"obfuscatedNumber":"••• ••• ••88","pushMode":"voice"}]}`), nil
		case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/verify/phone"):
			var body struct {
				PhoneNumber struct {
					ID int `json:"id"`
				} `json:"phoneNumber"`
				Mode string `json:"mode"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Fatal(err)
			}
			requestedPhoneID = body.PhoneNumber.ID
			return response(`{}`), nil
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/verify/phone/securitycode"):
			var body struct {
				SecurityCode struct {
					Code string `json:"code"`
				} `json:"securityCode"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Fatal(err)
			}
			verifiedCode = body.SecurityCode.Code
			return response(`{}`), nil
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/2sv/trust"):
			return response(`{}`), nil
		case strings.Contains(r.URL.Path, "/validate") || strings.Contains(r.URL.Path, "/accountLogin"):
			return response(`{"webservices":{"photos":{"url":"https://p01-ckdatabasews.icloud.com","status":"active"},"ckdatabasews":{"url":"https://p01-ckdatabasews.icloud.com","status":"active"}}}`), nil
		default:
			t.Errorf("unexpected auth request: %s %s", r.Method, r.URL.String())
			return &http.Response{StatusCode: 500, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(`{}`))}, nil
		}
	})
	b.http = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		return response(`{"zones":[{"zoneID":{"zoneName":"PrimarySync"}}]}`), nil
	})}

	awaiting := &envelope{Version: 1, State: "awaiting-2fa", AppleID: "test@example.com", Upstream: api.NewSession()}
	rawSession, err := json.Marshal(awaiting)
	if err != nil {
		t.Fatal(err)
	}

	// 1. sms-options returns only masked phone numbers (never the full dial number).
	w := call(t, b, "/v1/auth", map[string]any{"action": "sms-options", "session": json.RawMessage(rawSession)})
	if w.Code != http.StatusOK {
		t.Fatalf("sms-options status=%d body=%s", w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), "555") || strings.Contains(w.Body.String(), "010") {
		t.Fatalf("unmasked phone number leaked in sms-options response: %s", w.Body.String())
	}
	var optionsResp struct {
		State        string           `json:"state"`
		Session      json.RawMessage  `json:"session"`
		PhoneNumbers []smsPhoneOption `json:"phoneNumbers"`
		Capabilities map[string]any   `json:"capabilities"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &optionsResp); err != nil {
		t.Fatal(err)
	}
	if optionsResp.State != "awaiting-2fa" || optionsResp.Capabilities["smsTwoFactor"] != true {
		t.Fatalf("unexpected sms-options response: %+v", optionsResp)
	}
	if len(optionsResp.PhoneNumbers) != 2 || optionsResp.PhoneNumbers[0].MaskedNumber != "••• 42" || optionsResp.PhoneNumbers[1].MaskedNumber != "••• ••• ••88" || optionsResp.PhoneNumbers[1].Mode != "voice" {
		t.Fatalf("unexpected masked phones: %+v", optionsResp.PhoneNumbers)
	}

	// 2. sms-request triggers SMS delivery while keeping awaiting-2fa.
	w = call(t, b, "/v1/auth", map[string]any{"action": "sms-request", "phoneId": 1, "mode": "sms", "session": optionsResp.Session})
	if w.Code != http.StatusOK || requestedPhoneID != 1 {
		t.Fatalf("sms-request status=%d phoneID=%d body=%s", w.Code, requestedPhoneID, w.Body.String())
	}

	// 3. sms-verify validates the 6-digit code and transitions to connected.
	w = call(t, b, "/v1/auth", map[string]any{"action": "sms-verify", "phoneId": 1, "mode": "sms", "code": "654321", "session": optionsResp.Session})
	if w.Code != http.StatusOK || verifiedCode != "654321" {
		t.Fatalf("sms-verify status=%d code=%s body=%s", w.Code, verifiedCode, w.Body.String())
	}
	var verifiedResp struct {
		State string `json:"state"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &verifiedResp); err != nil {
		t.Fatal(err)
	}
	if verifiedResp.State != "connected" {
		t.Fatalf("state=%q, want connected", verifiedResp.State)
	}
}

func TestEditedLivePhotoMotionDownload(t *testing.T) {
	b := newBridge([]byte(testToken))
	payload := []byte("edited-live-photo-motion-bytes")
	fp := resourceFingerprint(map[string]json.RawMessage{
		"size":         json.RawMessage(strconv.Itoa(len(payload))),
		"fileChecksum": json.RawMessage(`"edited-motion-checksum"`),
		"downloadURL":  json.RawMessage(`"https://cvws.icloud-content.com/edited.mov"`),
	})
	b.http = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/records/lookup"):
			return response(`{"records":[{"recordName":"asset-1","recordType":"CPLAsset","fields":{"resVidComplRes":{"value":{"size":` + strconv.Itoa(len(payload)) + `,"fileChecksum":"edited-motion-checksum","downloadURL":"https://cvws.icloud-content.com/edited.mov"}}}}]}`), nil
		case r.URL.Host == "cvws.icloud-content.com":
			return response(string(payload)), nil
		default:
			t.Errorf("unexpected request: %s", r.URL.String())
			return &http.Response{StatusCode: 500, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(""))}, nil
		}
	})}

	req := httptest.NewRequest(http.MethodGet, "/v1/capabilities", nil)
	req.Header.Set("Authorization", "Bearer "+testToken)
	capW := httptest.NewRecorder()
	b.ServeHTTP(capW, req)
	var capResp struct {
		Capabilities map[string]any `json:"capabilities"`
	}
	if err := json.Unmarshal(capW.Body.Bytes(), &capResp); err != nil {
		t.Fatal(err)
	}
	if capResp.Capabilities["editedLivePhotoPairing"] != true {
		t.Fatalf("editedLivePhotoPairing=%v, want true", capResp.Capabilities["editedLivePhotoPairing"])
	}

	w := call(t, b, "/v1/download", map[string]any{
		"session":             testSession(t),
		"library":             map[string]any{"area": "private", "zoneID": map[string]string{"zoneName": "PrimarySync"}},
		"recordId":            "asset-1",
		"resourceKey":         "resVidComplRes",
		"expectedFingerprint": fp,
	})
	if w.Code != http.StatusOK {
		t.Fatalf("download resVidComplRes status=%d body=%s", w.Code, w.Body.String())
	}
	if !bytes.Equal(w.Body.Bytes(), payload) {
		t.Fatalf("payload=%q, want %q", w.Body.String(), string(payload))
	}
}

func TestDownloadURLCacheHitsAndRefreshOn403(t *testing.T) {
	b := newBridge([]byte(testToken))
	now := time.Date(2026, 12, 21, 16, 0, 0, 0, time.UTC)
	b.now = func() time.Time { return now }
	payload := "0123456789ABCDEF"
	var lookups atomic.Int64
	var urlVersion atomic.Int64
	urlVersion.Store(1)
	var expiredV1 atomic.Bool

	b.http = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/records/lookup"):
			lookups.Add(1)
			v := urlVersion.Load()
			u := fmt.Sprintf("https://cvws.icloud-content.com/video-v%d.mov", v)
			return response(`{"records":[{"recordName":"asset-big","recordType":"CPLAsset","fields":{"resOriginalRes":{"value":{"size":` + strconv.Itoa(len(payload)) + `,"fileChecksum":"big-video-checksum","downloadURL":"` + u + `"}}}}]}`), nil
		case r.URL.Host == "cvws.icloud-content.com":
			if strings.Contains(r.URL.Path, "video-v1") && expiredV1.Load() {
				resp := response("expired")
				resp.StatusCode = http.StatusForbidden
				return resp, nil
			}
			return rangedResponse(payload, r), nil
		default:
			t.Errorf("unexpected request: %s", r.URL.String())
			return &http.Response{StatusCode: 500, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(""))}, nil
		}
	})}

	downloadSeg := func(rng string) *httptest.ResponseRecorder {
		body, _ := json.Marshal(map[string]any{
			"session":     testSession(t),
			"library":     map[string]any{"area": "private", "zoneID": map[string]string{"zoneName": "PrimarySync"}},
			"recordId":    "asset-big",
			"resourceKey": "resOriginalRes",
		})
		req := httptest.NewRequest(http.MethodPost, "/v1/download", bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+testToken)
		req.Header.Set("Range", rng)
		w := httptest.NewRecorder()
		b.ServeHTTP(w, req)
		return w
	}

	// Segment 1: cache miss -> 1 CloudKit lookup.
	w1 := downloadSeg("bytes=0-3")
	if w1.Code != http.StatusPartialContent || w1.Body.String() != "0123" {
		t.Fatalf("seg1 status=%d body=%q", w1.Code, w1.Body.String())
	}
	// Segments 2 and 3: cache hits -> still only 1 CloudKit lookup total.
	w2 := downloadSeg("bytes=4-7")
	w3 := downloadSeg("bytes=8-11")
	if w2.Code != http.StatusPartialContent || w2.Body.String() != "4567" || w3.Code != http.StatusPartialContent || w3.Body.String() != "89AB" {
		t.Fatalf("seg2=%d(%q) seg3=%d(%q)", w2.Code, w2.Body.String(), w3.Code, w3.Body.String())
	}
	if lookups.Load() != 1 {
		t.Fatalf("expected 1 CloudKit lookup across 3 segments, got %d", lookups.Load())
	}

	// Expire v1 CDN URL and rotate to v2; segment 4 should hit cache, see 403, evict, re-lookup, and succeed.
	expiredV1.Store(true)
	urlVersion.Store(2)
	w4 := downloadSeg("bytes=12-15")
	if w4.Code != http.StatusPartialContent || w4.Body.String() != "CDEF" {
		t.Fatalf("seg4 after refresh status=%d body=%q", w4.Code, w4.Body.String())
	}
	if lookups.Load() != 2 {
		t.Fatalf("expected 2 lookups after 403 refresh, got %d", lookups.Load())
	}

	// Advance clock past TTL -> next request misses cache and triggers a fresh lookup.
	now = now.Add(urlCacheTTL + time.Second)
	w5 := downloadSeg("bytes=0-3")
	if w5.Code != http.StatusPartialContent || w5.Body.String() != "0123" {
		t.Fatalf("seg5 after TTL status=%d body=%q", w5.Code, w5.Body.String())
	}
	if lookups.Load() != 3 {
		t.Fatalf("expected 3 lookups after TTL expiry, got %d", lookups.Load())
	}

	// Verify /v1/stats reports cache hits, misses, refreshes, and uptimeSeconds.
	statsReq := httptest.NewRequest(http.MethodGet, "/v1/stats", nil)
	statsReq.Header.Set("Authorization", "Bearer "+testToken)
	statsW := httptest.NewRecorder()
	b.ServeHTTP(statsW, statsReq)
	var statsResp struct {
		Stats map[string]int64 `json:"stats"`
	}
	if err := json.Unmarshal(statsW.Body.Bytes(), &statsResp); err != nil {
		t.Fatal(err)
	}
	if statsResp.Stats["urlCacheHits"] != 3 || statsResp.Stats["urlCacheMisses"] != 2 || statsResp.Stats["urlRefreshes"] != 1 {
		t.Fatalf("unexpected stats: %+v", statsResp.Stats)
	}
}

func TestPeopleInventoryPaginationAndCapabilities(t *testing.T) {
	b := newBridge([]byte(testToken))
	var queries []struct {
		recordType string
		marker     string
	}
	b.http = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		if !strings.HasSuffix(r.URL.Path, "/records/query") {
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
		var body struct {
			ContinuationMarker string `json:"continuationMarker"`
			Query              struct {
				RecordType string `json:"recordType"`
			} `json:"query"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		queries = append(queries, struct {
			recordType string
			marker     string
		}{body.Query.RecordType, body.ContinuationMarker})
		switch {
		case body.Query.RecordType == "CPLPerson" && body.ContinuationMarker == "":
			return response(`{"records":[{"recordName":"p1","recordType":"CPLPerson","fields":{"fullName":{"value":"Ada Lovelace","type":"STRING"}}}],"continuationMarker":"p-page-2"}`), nil
		case body.Query.RecordType == "CPLPerson" && body.ContinuationMarker == "p-page-2":
			return response(`{"records":[{"recordName":"p2","recordType":"CPLPerson","fields":{"fullName":{"value":"Grace Hopper","type":"STRING"}}}]}`), nil
		case body.Query.RecordType == "CPLFaceCrop" && body.ContinuationMarker == "":
			return response(`{"records":[{"recordName":"fc1","recordType":"CPLFaceCrop","fields":{"personIdentifier":{"value":"p1","type":"STRING"},"assetIdentifier":{"value":"asset-1","type":"STRING"},"positionX":{"value":0.5},"positionY":{"value":0.5},"size":{"value":0.2}}}]}`), nil
		default:
			t.Fatalf("unexpected query: %+v", body)
			return nil, nil
		}
	})}

	lib := &library{Area: "private", ZoneID: map[string]string{"zoneName": "PrimarySync"}}
	// Rejects people on SharedCollection zones and when albumId is supplied.
	badCol := call(t, b, "/v1/inventory", request{
		Session: testSession(t),
		Kind:    "people",
		Library: &library{Area: "private", ZoneID: map[string]string{"zoneName": "SharedCollection-123"}},
	})
	if badCol.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for people on SharedCollection, got %d", badCol.Code)
	}
	badAlbum := call(t, b, "/v1/inventory", request{Session: testSession(t), Kind: "people", Library: lib, AlbumID: "a1"})
	if badAlbum.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for people with albumId, got %d", badAlbum.Code)
	}

	var allRecords []map[string]any
	cursor := ""
	for page := 0; page < 5; page++ {
		w := call(t, b, "/v1/inventory", request{Session: testSession(t), Kind: "people", Library: lib, Limit: 50, Cursor: cursor})
		if w.Code != http.StatusOK {
			t.Fatalf("people page %d failed: %d %s", page, w.Code, w.Body)
		}
		var out struct {
			Records      []map[string]any `json:"records"`
			NextCursor   string           `json:"nextCursor"`
			Complete     bool             `json:"complete"`
			Capabilities map[string]any   `json:"capabilities"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		if out.Capabilities["people"] != true {
			t.Fatalf("expected capabilities.people=true, got %+v", out.Capabilities["people"])
		}
		allRecords = append(allRecords, out.Records...)
		if out.Complete {
			if out.NextCursor != "" {
				t.Fatalf("expected empty nextCursor on complete page, got %q", out.NextCursor)
			}
			break
		}
		cursor = out.NextCursor
	}
	if len(queries) != 3 || len(allRecords) != 3 {
		t.Fatalf("expected 3 queries and 3 records, got queries=%+v records=%d", queries, len(allRecords))
	}
	if queries[0].recordType != "CPLPerson" || queries[1].marker != "p-page-2" || queries[2].recordType != "CPLFaceCrop" {
		t.Fatalf("unexpected query sequence: %+v", queries)
	}
}

func TestTwoFactorWrongCodePreservesAwaiting2FA(t *testing.T) {
	for _, tc := range []struct {
		name      string
		action    string
		extra     map[string]any
		status    int
		wantState string
	}{
		{name: "two-factor wrong code keeps awaiting-2fa", action: "two-factor", extra: map[string]any{"code": "000000"}, status: http.StatusBadRequest, wantState: "awaiting-2fa"},
		{name: "sms-verify wrong code keeps awaiting-2fa", action: "sms-verify", extra: map[string]any{"code": "000000", "phoneId": 1, "mode": "sms"}, status: http.StatusBadRequest, wantState: "awaiting-2fa"},
		{name: "two-factor expired session requires reauth", action: "two-factor", extra: map[string]any{"code": "000000"}, status: http.StatusUnauthorized, wantState: "reauthentication-required"},
		{name: "sms-verify expired session requires reauth", action: "sms-verify", extra: map[string]any{"code": "000000", "phoneId": 1, "mode": "sms"}, status: http.StatusForbidden, wantState: "reauthentication-required"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			b := newBridge([]byte(testToken))
			b.authTransport = transportFunc(func(r *http.Request) (*http.Response, error) {
				return &http.Response{
					StatusCode: tc.status,
					Status:     fmt.Sprintf("%d %s", tc.status, http.StatusText(tc.status)),
					Header:     make(http.Header),
					Body:       io.NopCloser(strings.NewReader(`{"service_errors":[{"code":"-21669"}]}`)),
				}, nil
			})
			awaiting := &envelope{Version: 1, State: "awaiting-2fa", AppleID: "test@example.com", Upstream: api.NewSession()}
			rawSession, err := json.Marshal(awaiting)
			if err != nil {
				t.Fatal(err)
			}
			reqBody := map[string]any{"action": tc.action, "session": json.RawMessage(rawSession)}
			for k, v := range tc.extra {
				reqBody[k] = v
			}
			w := call(t, b, "/v1/auth", reqBody)
			if w.Code != http.StatusOK {
				t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
			}
			var resp struct {
				State string `json:"state"`
			}
			if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
				t.Fatal(err)
			}
			if resp.State != tc.wantState {
				t.Fatalf("state=%q, want %q", resp.State, tc.wantState)
			}
		})
	}
}

func TestDownloadClearsWriteDeadlineForKeepAliveReuse(t *testing.T) {
	prevIdle := downloadIdleTimeout
	downloadIdleTimeout = 80 * time.Millisecond
	t.Cleanup(func() { downloadIdleTimeout = prevIdle })

	b := newBridge([]byte(testToken))
	payload := []byte("keep-alive-payload")
	fp := resourceFingerprint(map[string]json.RawMessage{
		"size":         json.RawMessage(strconv.Itoa(len(payload))),
		"fileChecksum": json.RawMessage(`"ka-checksum"`),
	})
	b.http = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		if strings.HasSuffix(r.URL.Path, "/records/lookup") {
			return response(fmt.Sprintf(`{"records":[{"recordName":"asset-ka","fields":{"resOriginalRes":{"value":{"size":%d,"fileChecksum":"ka-checksum","downloadURL":"https://cvws.icloud-content.com/ka"}}}}]}`, len(payload))), nil
		}
		return &http.Response{
			StatusCode:    http.StatusOK,
			Header:        http.Header{"Content-Type": {"application/octet-stream"}},
			ContentLength: int64(len(payload)),
			Body:          io.NopCloser(bytes.NewReader(payload)),
		}, nil
	})}

	srv := httptest.NewServer(b)
	defer srv.Close()

	client := &http.Client{Transport: &http.Transport{MaxIdleConnsPerHost: 1}}
	defer client.CloseIdleConnections()

	dlBody, _ := json.Marshal(map[string]any{
		"session":             testSession(t),
		"library":             map[string]any{"area": "private", "zoneID": map[string]string{"zoneName": "PrimarySync"}},
		"recordId":            "asset-ka",
		"resourceKey":         "resOriginalRes",
		"expectedFingerprint": fp,
	})
	dlReq, err := http.NewRequest(http.MethodPost, srv.URL+"/v1/download", bytes.NewReader(dlBody))
	if err != nil {
		t.Fatal(err)
	}
	dlReq.Header.Set("Authorization", "Bearer "+testToken)
	dlResp, err := client.Do(dlReq)
	if err != nil {
		t.Fatalf("download failed: %v", err)
	}
	got, err := io.ReadAll(dlResp.Body)
	dlResp.Body.Close()
	if err != nil || dlResp.StatusCode != http.StatusOK || !bytes.Equal(got, payload) {
		t.Fatalf("download status=%d body=%q err=%v", dlResp.StatusCode, got, err)
	}

	// Wait longer than downloadIdleTimeout so an uncleared write deadline would already be expired.
	time.Sleep(140 * time.Millisecond)

	var reused bool
	trace := &httptrace.ClientTrace{GotConn: func(info httptrace.GotConnInfo) { reused = info.Reused }}
	nextReq, err := http.NewRequestWithContext(httptrace.WithClientTrace(context.Background(), trace), http.MethodGet, srv.URL+"/v1/capabilities", nil)
	if err != nil {
		t.Fatal(err)
	}
	nextReq.Header.Set("Authorization", "Bearer "+testToken)
	nextResp, err := client.Do(nextReq)
	if err != nil {
		t.Fatalf("keep-alive request after download failed: %v", err)
	}
	_, _ = io.ReadAll(nextResp.Body)
	nextResp.Body.Close()
	if nextResp.StatusCode != http.StatusOK {
		t.Fatalf("keep-alive status=%d, want 200", nextResp.StatusCode)
	}
	if !reused {
		t.Fatal("expected HTTP/1.1 keep-alive connection to be reused")
	}
}
