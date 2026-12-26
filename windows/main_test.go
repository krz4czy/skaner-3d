package main

import "testing"

func TestDNSName(t *testing.T) {
	raw := []byte(`{"Self":{"DNSName":"biurko.tailnet.ts.net."},"Peer":{"x":{"DNSName":"telefon.tailnet.ts.net."}}}`)
	if got := dnsName(raw); got != "biurko.tailnet.ts.net" {
		t.Fatalf("dnsName = %q", got)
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
