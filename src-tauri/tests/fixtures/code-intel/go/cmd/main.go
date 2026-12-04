package main

import "fmt"

import (
	api "example.com/demo/pkg"
	_ "example.com/demo/pkg/blank"
	. "example.com/demo/pkg/dot"
	"example.com/demo/unknown"
)

func main() {
	api.Greet()
	fmt.Println(api.Greet())
	DotFunc()
	unknown.Missing()
}
