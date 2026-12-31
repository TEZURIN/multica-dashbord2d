package repocache

import (
	"context"
	"errors"
	"fmt"
	"os"
)

// ErrCommitMissing means the repository does not hold the commit asked for,
// also after a fetch: its branch was deleted, or it lives in a fork.
var ErrCommitMissing = errors.New("commit not found in the repository")

// CreateRunCheckout checks one commit out into dest, which must not exist, as
// a clone of its own. Code that runs there can change its git configuration
// or its object files without reaching the cache that agents check out from.
func (c *Cache) CreateRunCheckout(ctx context.Context, workspaceID, repoURL, commit, dest string) error {
	if !fullObjectID.MatchString(commit) {
		return ErrCommitMissing
	}
	unlock, err := c.lockRepoURLContext(ctx, workspaceID, repoURL)
	if err != nil {
		return err
	}
	defer unlock()
	barePath, err := c.prepareBarePathContext(ctx, workspaceID, repoURL)
	if err != nil {
		return err
	}
	if !isBareRepo(barePath) {
		return fmt.Errorf("repo not found in cache: %s", repoURL)
	}
	MarkUsed(barePath, c.logger)
	c.configureRepoCABundleLogged(ctx, barePath)
	_, fetchErr := refreshForCheckoutContext(ctx, barePath, commit, true)
	if err := ctx.Err(); err != nil {
		return context.Cause(ctx)
	}
	if !gitRefExistsContext(withNoLazyFetch(ctx), barePath, commit+"^{commit}") {
		if fetchErr != nil {
			return fetchErr
		}
		return ErrCommitMissing
	}
	if _, err := os.Lstat(dest); !os.IsNotExist(err) {
		return fmt.Errorf("%w: %s", ErrCheckoutPathTaken, dest)
	}
	_, err = createIsolatedCheckoutContext(ctx, barePath, repoURL, dest, "multica-result", commit, commit, "", nil, true)
	return err
}
