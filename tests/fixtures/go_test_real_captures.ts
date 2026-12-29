// CAPTURE: literal output of `go test -v` (go1.27.4 windows/amd64, no network) run in a scratch module `example.test/m` of small packages a, b, d and e, each with a single *_test.go. a: TestSame logs a reason, prints a line and calls os.Exit(1). b and e: TestSame logs and passes. d: two t.Parallel tests, a slow pass and a fast fail. Only the line endings were folded to LF; no other byte was touched.

// Package a ends its whole test binary with os.Exit, so TestSame has no result line; package b then runs a test of the same name that passes.
export const CAPTURE_GO_V_EXIT_THEN_SAME_NAME_PASS = `=== RUN   TestSame
    a_test.go:10: reason: config file missing
fatal: cannot continue
FAIL\texample.test/m/a\t0.014s
=== RUN   TestSame
    b_test.go:6: fine
--- PASS: TestSame (0.00s)
PASS
ok  \texample.test/m/b\t0.012s
FAIL
`

// Two passing packages whose tests share a name.
export const CAPTURE_GO_V_TWO_PASSING_PACKAGES = `=== RUN   TestSame
    b_test.go:6: fine
--- PASS: TestSame (0.00s)
PASS
ok  \texample.test/m/b\t0.011s
=== RUN   TestSame
    e_test.go:6: also fine
--- PASS: TestSame (0.00s)
PASS
ok  \texample.test/m/e\t0.010s
`

// Parallel tests: the results of the two tests are mixed, and a failing one finishes first.
export const CAPTURE_GO_V_PARALLEL_MIXED = `=== RUN   TestSlowPass
=== PAUSE TestSlowPass
=== RUN   TestFastFail
=== PAUSE TestFastFail
=== CONT  TestSlowPass
=== CONT  TestFastFail
    d_test.go:16: fast fail log
    d_test.go:17: expected 1, got 2
--- FAIL: TestFastFail (0.00s)
=== NAME  TestSlowPass
    d_test.go:10: slow pass log
--- PASS: TestSlowPass (0.08s)
FAIL
FAIL\texample.test/m/d\t0.094s
FAIL
`
