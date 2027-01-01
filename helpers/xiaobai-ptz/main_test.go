package main

import (
	"bytes"
	"testing"
)

func TestSteps(t *testing.T) {
	for direction, code := range map[string]byte{"up": 1, "down": 2, "left": 3, "right": 6} {
		payload, ok := step(direction)
		if !ok || !bytes.Equal(payload, []byte{code, 0, 0, 0, 0, 0, 0, 0}) {
			t.Fatalf("incorrect step for %s", direction)
		}
	}
	if _, ok := step("stop"); ok {
		t.Fatal("a non-step operation was accepted")
	}
}

func TestSource(t *testing.T) {
	valid := "xiaomi://192.168.1.2?model=chuangmi.camera.xiaobai&uid=test"
	if !validSource(valid) {
		t.Fatal("verified model and LAN source were rejected")
	}
	for _, raw := range []string{"xiaomi://203.0.113.2?model=chuangmi.camera.xiaobai&uid=test", "xiaomi://192.168.1.2?model=chuangmi.camera.v2&uid=test"} {
		if validSource(raw) {
			t.Fatal("unexpected address or model was accepted")
		}
	}
}
