// Authenticated, single-step control for the 2017 Xiaomi Xiaobai.
package main

import (
	"bufio"
	"fmt"
	"net/netip"
	"net/url"
	"os"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/xiaomi/legacy"
)

const (
	model          = "chuangmi.camera.xiaobai"
	panTiltCommand = 0x1001
)

// The model's Mi Home plugin uses these four codes with a zero second byte
// for one short movement. Other operations, including long moves, are excluded.
func step(direction string) ([]byte, bool) {
	codes := map[string]byte{"up": 1, "down": 2, "left": 3, "right": 6}
	code, ok := codes[direction]
	return []byte{code, 0, 0, 0, 0, 0, 0, 0}, ok
}

func validSource(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "xiaomi" || u.User != nil || u.Port() != "" || u.Fragment != "" ||
		u.Query().Get("model") != model || u.Query().Get("uid") == "" {
		return false
	}
	ip, err := netip.ParseAddr(u.Hostname())
	return err == nil && ip.Is4() && ip.IsPrivate()
}

func main() {
	if len(os.Args) != 1 {
		os.Exit(2)
	}
	input := bufio.NewScanner(os.Stdin)
	input.Buffer(make([]byte, 4096), 16384)
	if !input.Scan() || !validSource(input.Text()) {
		os.Exit(2)
	}
	if !serve(input.Text(), input) {
		os.Exit(1)
	}
}

func serve(source string, input *bufio.Scanner) bool {
	camera, err := legacy.NewClient(source)
	if err != nil {
		return false
	}
	defer camera.Close()
	_ = camera.SetDeadline(time.Now().Add(90 * time.Second))
	for input.Scan() {
		payload, ok := step(input.Text())
		if !ok || camera.WriteCommand(panTiltCommand, payload) != nil {
			fmt.Println("XIAOBAI_PTZ_REJECTED")
			return false
		}
		fmt.Println("XIAOBAI_PTZ_ACCEPTED")
		_ = camera.SetDeadline(time.Now().Add(90 * time.Second))
	}
	return input.Err() == nil
}
