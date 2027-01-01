package scheduler

import (
	"context"
	"time"
)

type WorkAutoTicker interface{ Tick(context.Context) error }

// WorkAutoJob moves the issues that go on without a person one step further.
// Everything it needs is in their rows, so a missed pass only delays a step.
func WorkAutoJob(ticker WorkAutoTicker) JobSpec {
	return JobSpec{
		Name: "work_auto", Cadence: 30 * time.Second, CatchUpMode: CatchUpLatestOnly, CatchUpWindow: time.Hour,
		// Long enough for GitHub to answer about a merge.
		RunTimeout: 2 * time.Minute, StaleTimeout: 3 * time.Minute, HeartbeatInterval: 10 * time.Second,
		AllowStaleReentry: true, MaxAttempts: 1, Scopes: StaticScopes(ScopeGlobal),
		Handler: func(ctx context.Context, _ HandlerInput) (HandlerResult, error) {
			return HandlerResult{}, ticker.Tick(ctx)
		},
	}
}
