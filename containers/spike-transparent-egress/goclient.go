// A Go program with its own transport: no proxy (Proxy: nil), the pure-Go resolver (CGO_ENABLED=0). Prints the status.
package main

import (
	"fmt"
	"net/http"
	"os"
	"time"
)

func main() {
	client := &http.Client{Timeout: 20 * time.Second, Transport: &http.Transport{Proxy: nil}}
	res, err := client.Get(os.Args[1])
	if err != nil {
		fmt.Println("error:", err)
		os.Exit(1)
	}
	fmt.Println(res.StatusCode)
}
