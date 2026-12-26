package main

import (
	"strings"
	"testing"
)

func TestDNSName(t *testing.T) {
	raw := []byte(`{"Self":{"DNSName":"biurko.tailnet.ts.net."},"Peer":{"x":{"DNSName":"telefon.tailnet.ts.net."}}}`)
	if got := dnsName(raw); got != "biurko.tailnet.ts.net" {
		t.Fatalf("dnsName = %q", got)
	}
}

func TestTailscaleStatusReadsDNSAndHTTPS(t *testing.T) {
	raw := []byte(`{"BackendState":"Running","CertDomains":["biurko.tailnet.ts.net"],"Self":{"DNSName":"biurko.tailnet.ts.net.","Online":true}}`)
	state := parseTailscaleStatus(raw)
	if state.DNSName != "biurko.tailnet.ts.net" || !state.HTTPSEnabled || state.BackendState != "Running" {
		t.Fatalf("status = %+v", state)
	}
	disabled := parseTailscaleStatus([]byte(`{"BackendState":"Running","CertDomains":[],"Self":{"DNSName":"biurko.tailnet.ts.net.","Online":true}}`))
	if !disabled.HTTPSKnown || disabled.HTTPSEnabled {
		t.Fatalf("expected HTTPS disabled, got %+v", disabled)
	}
	if msg := tailscaleStateError(parseTailscaleStatus([]byte(`{"BackendState":"NeedsLogin"}`))); msg == "" {
		t.Fatal("expected a login error")
	}
	if msg := classifyTailscaleFailure("HTTPS is not enabled", nil); !strings.Contains(msg, "login.tailscale.com/admin/dns") {
		t.Fatalf("https message = %q", msg)
	}
	if msg := classifyTailscaleFailure("Access denied: serve config denied", nil); !strings.Contains(msg, "administrator") {
		t.Fatalf("admin message = %q", msg)
	}
}

func TestPythonPthKeepsBackendWithSpaces(t *testing.T) {
	backend := `C:\Users\Ciupapi Munianio\AppData\Local\Skaner3D\backend`
	got := pythonPthContent(backend)
	want := "python312.zip\n.\nLib\\site-packages\n" + backend + "\nimport site\n"
	if got != want {
		t.Fatalf("pth = %q", got)
	}
}
