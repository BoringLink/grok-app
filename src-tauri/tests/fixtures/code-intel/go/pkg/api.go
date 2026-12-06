package pkg

type Runner struct{}
type Service interface{}
type Alias = string

const (
	Version = "1.0"
	Count   = 2
)

var (
	Enabled = true
	Label   = "demo"
)

func Greet() string {
	return "hello"
}

func (runner *Runner) Execute() string {
	return Greet()
}
