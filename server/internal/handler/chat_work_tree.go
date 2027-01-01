package handler

import (
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5/pgtype"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// What a chat opened beside the Work tree is about (chat_session.work_tree_scope).
const (
	workTreeScopeProject   = "project"
	workTreeScopeWorkspace = "workspace"
)

const workTreeTitleMaxRunes = 200

// workTreeScopeFor is the scope a new tree chat is stored with.
func workTreeScopeFor(projectID pgtype.UUID) pgtype.Text {
	if projectID.Valid {
		return pgtype.Text{String: workTreeScopeProject, Valid: true}
	}
	return pgtype.Text{String: workTreeScopeWorkspace, Valid: true}
}

// prependWorkTreeScope tells the agent, before the first message of a turn,
// that the chat is about a whole tree of issues and which ones belong to it.
// projectID is the project this run may see (chatRunProjectID).
//
// Like a quote it is text rather than a new field, so that every daemon
// already installed delivers it. It names no issue: the agent reads them
// itself, with the access of the run.
func prependWorkTreeScope(cs db.ChatSession, projectID pgtype.UUID, projectTitle string, messages []db.ChatMessage) {
	note := workTreeScopeNote(cs.WorkTreeScope.String, projectID, projectTitle)
	if note == "" {
		return
	}
	for i, m := range messages {
		if strings.TrimSpace(m.Content) != "" {
			messages[i].Content = note + "\n\n" + m.Content
			return
		}
	}
}

func workTreeScopeNote(scope string, projectID pgtype.UUID, projectTitle string) string {
	var which, list, limit string
	switch {
	case scope == workTreeScopeProject && projectID.Valid:
		title := strings.Join(strings.Fields(referenceText(projectTitle)), " ")
		if runes := []rune(title); len(runes) > workTreeTitleMaxRunes {
			title = string(runes[:workTreeTitleMaxRunes]) + "..."
		}
		id := uuidToString(projectID)
		which = fmt.Sprintf("every issue of the project %q (id %s)", title, id)
		list = "multica issue list --project " + id
		limit = "Issues of other projects are not part of it: leave them alone unless the user names one."
	case scope == workTreeScopeProject:
		return "[The user wrote this beside the task tree of a project that this run can no longer open. Say so, and do not take issues from elsewhere in its place.]"
	case scope == workTreeScopeWorkspace:
		which = "every issue of this workspace that you can read, in all projects and in none"
		list = "multica issue list"
	default:
		return ""
	}
	note := fmt.Sprintf("[The user wrote this beside the task tree, about the whole tree and not about one issue. The tree is %s: sub-issues at every level, and also issues that a search or filter hides on the user's screen. "+
		"List it with `%s --limit %d --output json`, and while has_more is true go on with --offset; parent_issue_id gives the nesting, and --include-closed adds cancelled issues. Read it again when you need its present state.",
		which, list, workTreeListPage)
	if limit != "" {
		note += " " + limit
	}
	return note + "]"
}

// workTreeListPage is the largest page `multica issue list` accepts.
const workTreeListPage = 100
