package main

import "testing"

func TestDNSName(t *testing.T) {
	raw := []byte(`{"Self":{"DNSName":"biurko.tailnet.ts.net."},"Peer":{"x":{"DNSName":"telefon.tailnet.ts.net."}}}`)
	if got := dnsName(raw); got != "biurko.tailnet.ts.net" {
		t.Fatalf("dnsName = %q", got)
	}
}
