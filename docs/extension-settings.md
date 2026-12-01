# Extension Settings

Every GitNext setting is described in the Visual Studio Code Settings Editor (search for `@ext:aimdev.gitnext`), and summarised in the [README](../README.md#extension-settings). This page documents the settings that need more explanation than fits in a description.

## Context Menu Actions Visibility

`gitnext.contextMenuActionsVisibility` customises which actions are displayed on GitNext's context menus. It's an object keyed by context menu, each containing the actions to show (`true`) or hide (`false`). Actions that aren't specified are visible.

For example, to hide "Rebase current branch on Branch..." from the branch context menu, and "Drop..." from the commit context menu:

```json
"gitnext.contextMenuActionsVisibility": {
	"branch": {
		"rebase": false
	},
	"commit": {
		"drop": false
	}
}
```

The context menus, and the key of each of their actions:

| Context Menu | Key | Action |
|---|---|---|
| `branch` (a local branch label) | `checkout` | Checkout Branch |
| | `rename` | Rename Branch... |
| | `delete` | Delete Branch... |
| | `merge` | Merge into current branch... |
| | `rebase` | Rebase current branch on Branch... |
| | `push` | Push Branch... |
| | `viewIssue` | View Issue |
| | `createPullRequest` | Create Pull Request... |
| | `createArchive` | Create Archive |
| | `selectInBranchesDropdown` | Select in Branches Dropdown |
| | `unselectInBranchesDropdown` | Unselect in Branches Dropdown |
| | `copyName` | Copy Branch Name to Clipboard |
| | `compare` | Compare with Branch... |
| `commit` (a commit row) | `addTag` | Add Tag... |
| | `createBranch` | Create Branch... |
| | `checkout` | Checkout... |
| | `cherrypick` | Cherry Pick... |
| | `revert` | Revert... |
| | `drop` | Drop... |
| | `merge` | Merge into current branch... |
| | `rebase` | Rebase current branch on this Commit... |
| | `reset` | Reset current branch to this Commit... |
| | `copyHash` | Copy Commit Hash to Clipboard |
| | `copySubject` | Copy Commit Subject to Clipboard |
| | `editMessage` | Edit Commit Message... |
| | `undoCommit` | Undo Commit... |
| | `fixup` | Fix Up Staged Changes into this Commit... |
| | `bisect` | Start Bisecting: This Commit is Bad / Good..., Mark as Good / Bad, Skip |
| | `savePatch` | Save as Patch... & Copy as Patch (and Save Commits as Patch... for selected commits) |
| `commitDetailsViewFile` (a file in the Commit Details View) | `viewDiff` | View Diff |
| | `viewFileAtThisRevision` | View File at this Revision |
| | `viewDiffWithWorkingFile` | View Diff with Working File |
| | `openFile` | Open File |
| | `markAsReviewed` | Mark as Reviewed |
| | `markAsNotReviewed` | Mark as Not Reviewed |
| | `resetFileToThisRevision` | Reset File to this Revision... |
| | `removeFromHistory` | Remove File from History... |
| | `copyAbsoluteFilePath` | Copy Absolute File Path to Clipboard |
| | `copyRelativeFilePath` | Copy Relative File Path to Clipboard |
| | `visualFileHistory` | Visual File History |
| | `stashFile` | Stash this File... (the Uncommitted Changes) |
| | `restoreFromStash` | Restore File from this Stash... (a stash) |
| `remoteBranch` (a remote branch label) | `checkout` | Checkout Branch... |
| | `delete` | Delete Remote Branch... |
| | `fetch` | Fetch into local branch... |
| | `merge` | Merge into current branch... |
| | `pull` | Pull into current branch... |
| | `viewIssue` | View Issue |
| | `createPullRequest` | Create Pull Request |
| | `createArchive` | Create Archive |
| | `selectInBranchesDropdown` | Select in Branches Dropdown |
| | `unselectInBranchesDropdown` | Unselect in Branches Dropdown |
| | `copyName` | Copy Branch Name to Clipboard |
| | `compare` | Compare with Branch... |
| `stash` (a stash label) | `apply` | Apply Stash... |
| | `createBranch` | Create Branch from Stash... |
| | `pop` | Pop Stash... |
| | `drop` | Drop Stash... |
| | `copyName` | Copy Stash Name to Clipboard |
| | `copyHash` | Copy Stash Hash to Clipboard |
| | `savePatch` | Save as Patch... |
| `tag` (a tag label) | `viewDetails` | View Details |
| | `delete` | Delete Tag... |
| | `push` | Push Tag... |
| | `createArchive` | Create Archive |
| | `copyName` | Copy Tag Name to Clipboard |
| `uncommittedChanges` (the Uncommitted Changes row) | `stash` | Stash uncommitted changes... |
| | `reset` | Reset uncommitted changes... |
| | `clean` | Clean untracked files... |
| | `openSourceControlView` | Open Source Control View |
| | `savePatch` | Save Changes as Patch... |
| | `applyPatch` | Apply Patch... |
| | `generateCommitMessage` | Generate Commit Message with AI... |

## Commit Details Action Bar & Diff View

* `gitnext.commitDetailsView.actions` (default: `["checkout", "createBranch", "cherrypick"]`) chooses which commit actions are shown as buttons in the Commit Details View action bar and in what order. You can also customise and reorder them interactively via **"Customize Action Buttons…"** at the bottom of the Commit Details View's `···` menu or in **Appearance · All Repositories** in GitNext's Settings panel. Supported action IDs: `checkout`, `createBranch`, `cherrypick`, `addTag`, `createWorktree`, `revert`, `drop`, `editMessage`, `undoCommit`, `fixup`, `merge`, `rebase`, `reset`, `bisectBad`, `bisectGood`, `bisectSkip`, `aiReview`, `copyHash`, `copySubject`, `savePatch`, `copyPatch`.
* `gitnext.diff.hideUnchangedRegions` (default: `false`) collapses unchanged context lines so only changed regions are shown when opening the Visual Studio Code Diff Editor (`diffEditor.hideUnchangedRegions.enabled`) and in GitNext's inline diff preview. It can also be toggled directly from the Diff Editor's top-right toolbar (`Diff View: Show Changes Only` / `Diff View: Show Full File`), the Commit Details View tab bar, per-file via **"View Diff (Changes Only)"** / **"View Diff (Full File)"** in the file context menu, or in GitNext's Settings panel.

## Blame

* `gitnext.blame.currentLine` (default: `true`) shows the blame of the line the cursor is on at its end, and `gitnext.blame.statusBar` (default: `true`) in the Status Bar. `gitnext.blame.statusBar.command` chooses what clicking it does: `viewLineHistory` (default), `inspect` (the Inspect view), `viewCommitInGitNext`, `openLineChanges` or `toggleFileBlame`.
* The annotations are templates (`gitnext.blame.currentLine.format`, `gitnext.blame.statusBar.format` & `gitnext.fileBlame.format`) of the tokens `${author}`, `${ago}`, `${date}`, `${agoOrDate}`, `${message}`, `${sha}` & `${pullRequest}`. `${' via 'pullRequest}` adds the text only when there's a value, and `${message|50?}` truncates it to 50 characters.
* `gitnext.defaultDateStyle` (default: `relative`) chooses whether `${agoOrDate}` is relative ("2 hours ago") or absolute. Absolute dates use the date format of each annotation (`gitnext.blame.currentLine.dateFormat`, `gitnext.blame.statusBar.dateFormat`, `gitnext.codeLens.dateFormat` & `gitnext.fileBlame.dateFormat`), otherwise `gitnext.defaultDateFormat`, then `gitnext.defaultDateShortFormat`, in the locale of `gitnext.defaultDateLocale`. Formats are made of Moment.js-style tokens `YYYY` `YY` `MMMM` `MMM` `MM` `M` `DD` `Do` `D` `dddd` `ddd` `HH` `H` `hh` `h` `mm` `ss` `A` `a`, with text in `[brackets]` kept as it is (e.g. `MMMM Do, YYYY h:mma`). An empty format is the short date of the locale.
* The pull request that introduced a commit (when it's known, from the PR & CI badges) is shown in the inline blame (`gitnext.blame.currentLine.pullRequests.enabled`), the Status Bar (`gitnext.blame.statusBar.pullRequests.enabled`) and hovers (`gitnext.hovers.pullRequests.enabled`).
* Hovers (`gitnext.hovers.enabled`) show the details of the commit: over the current line (`gitnext.hovers.currentLine.enabled`, over the line or only its annotation with `gitnext.hovers.currentLine.over`, with the details and the changes with `gitnext.hovers.currentLine.details` & `gitnext.hovers.currentLine.changes`), and over the File Blame annotations (`gitnext.hovers.annotations.enabled`).
* The File Blame, File Changes & File Heatmap are toggled for each file, or for all files in the window (`gitnext.fileBlame.toggleMode`, `gitnext.fileChanges.toggleMode` & `gitnext.fileHeatmap.toggleMode`), and marked in the gutter, on the whole line and alongside the scrollbar (`gitnext.fileBlame.highlight.locations`, `gitnext.fileChanges.locations` & `gitnext.fileHeatmap.locations`). Every one of these settings is also in the "Editor Annotations" section of GitNext's Settings panel, with a live preview of each feature.
* `gitnext.blame.ignoreWhitespace` (default: `false`) ignores changes to whitespace (`git blame -w`), in the blame of the current line, the Status Bar and the File Blame.
* `gitnext.blame.ignoreRevsFile` (default: `.git-blame-ignore-revs`) is the file, relative to the root of the repository, listing the commits that blame ignores (`git blame --ignore-revs-file`, Git 2.23 or later), e.g. commits that only reformat code. It's only used when it exists, so repositories without it are blamed as usual. An empty value doesn't ignore any commits. The file has a commit hash on each line (lines starting with `#` are comments), the same format as GitHub's.

## AI (Explain Commit & Generate Commit Message)

All `gitnext.ai.*` settings can also be configured directly in the **AI · All Repositories** section of the Settings panel in the GitNext View.

* `gitnext.ai.commitMessage.enabled` (default: `true`) adds an action to the Source Control view (`gitnext.ai.generateCommitMessage`) and a `"Generate Commit Message with AI…"` action on Uncommitted Changes in the GitNext View, drafting a commit message from your staged changes (or unstaged & untracked changes when nothing is staged).
* `gitnext.ai.explainCommit.enabled` (default: `false`) shows an `"Explain"` tab in the Commit Details View, where a language model explains the commit: a summary, its main changes, and what's worth checking.

`gitnext.ai.provider` (default: `"VS Code"`) chooses how the model is called for both features:

| Provider | Default Base URL | Default Model | API Key Required |
|---|---|---|---|
| `VS Code` | *(Language Model API in Visual Studio Code 1.90+, e.g. GitHub Copilot Chat)* | — | No |
| `DeepSeek` | `https://api.deepseek.com` | `deepseek-chat` | Yes |
| `Kimi` | `https://api.moonshot.cn/v1` | *(set `gitnext.ai.model`)* | Yes |
| `Doubao` | `https://ark.cn-beijing.volces.com/api/v3` | *(set `gitnext.ai.model`)* | Yes |
| `Qwen` | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen-plus` | Yes |
| `OpenAI` | `https://api.openai.com/v1` | *(set `gitnext.ai.model`)* | Yes |
| `Ollama` | `http://localhost:11434/v1` | *(auto-discovered via `/models`, or set `gitnext.ai.model`)* | No |
| `Magpie` | The address of Magpie's local gateway in `~/.config/magpie/gateway.json` (otherwise `http://127.0.0.1:3425/v1`) | *(auto-discovered via `/models`, or set `gitnext.ai.model`)* | No |
| `CC Switch` | `http://127.0.0.1:15721/v1` (CC Switch's local routing; requests go to the provider selected for Codex) | *(auto-discovered via `/models` or active route, or set `gitnext.ai.model`)* | No |
| `OpenAI Compatible` | *(set `gitnext.ai.baseUrl`)* | *(set `gitnext.ai.model`)* | Optional |

* `gitnext.ai.baseUrl` overrides the provider's default API base URL (`/chat/completions` is appended), and `gitnext.ai.model` sets or overrides the model (or endpoint ID). In GitNext's Settings panel, clicking **Detect Models** queries `<baseUrl>/models` and lists available models as one-click chips. The same language model configuration is shared by **Explain Commit**, **Generate Commit Message**, **AI Code Review** (`GitNext: AI Review Uncommitted Changes...`), **AI PR Summary / Release Notes** (`GitNext: AI Generate PR Summary / Release Notes...`), and **Conflict Assistant** merge suggestions. All `gitnext.ai.*` settings (`commitMessage.enabled`, `explainCommit.enabled`, `provider`, `baseUrl` & `model`) are machine-scoped, so workspace `.vscode/settings.json` files can't enable AI requests or redirect endpoints.
* API keys are set per provider in GitNext's Settings panel (`"Set API Key…"`), with `"GitNext: Set AI API Key..."`, or from the prompt when a key hasn't been set, and deleted with `"Clear API Key"` / `"GitNext: Clear AI API Key"`. Keys are stored in Visual Studio Code's Secret Storage, never in settings.
* Nothing is sent until you ask to explain a commit or generate a commit message. The first time (and whenever the provider or destination host changes), it says what's sent (up to 3,000 lines of changes) and names the model, provider & destination host. While streaming, a "Stop" button cancels the request; afterwards, "Model…" reopens model selection and resets saved consent.
* The explanation is written in the language GitNext is displayed in (`gitnext.language`), and may be inaccurate.

## Max Depth of Repo Search

`gitnext.maxDepthOfRepoSearch` (default: `0`) is how many levels of subfolders GitNext searches when it discovers the repositories in the workspace:

* `0`: Only the workspace folders themselves (and the repository that contains each of them).
* `1`: The workspace folders, and their immediate subfolders.
* `2` or more: Each further level of subfolders.

Searching stops at the first repository found on each path, so repositories nested inside another repository (other than submodules) aren't discovered. They can be added with the command "GitNext: Add Git Repository...". Larger values make the search slower in workspaces with many folders. Changing the setting triggers a new search.

## Custom Pull Request Providers

The "Pull Request Creation" integration (configured in the Repository Settings of the GitNext View) opens a pre-filled Pull Request form from a branch's context menu. Bitbucket, GitHub & GitLab are built-in. Other providers (e.g. a self-hosted Gitea or Azure DevOps Server) are added with `gitnext.customPullRequestProviders`, an array of providers, each with:

* `name`: A unique display name, which is listed as a provider in the Repository Settings.
* `templateUrl`: The URL that creates a Pull Request, containing the variables below.

| Variable | Value | Example |
|---|---|---|
| `$1` | Host Root URL | `https://git.example.com` |
| `$2` | Source Owner | `alice` |
| `$3` | Source Repo | `project` |
| `$4` | Source Branch | `feature/login` |
| `$5` | Destination Owner | `team` |
| `$6` | Destination Repo | `project` |
| `$7` | Destination Project ID (GitLab) | `123` |
| `$8` | Destination Branch | `main` |

The values are prefilled from the repository's remotes when the integration is configured, and can be edited there.

For example, a self-hosted Gitea server (which uses the same compare URL as GitHub):

```json
"gitnext.customPullRequestProviders": [
	{
		"name": "Gitea",
		"templateUrl": "$1/$5/$6/compare/$8...$2:$4"
	}
]
```

For reference, the built-in providers use these template URLs:

| Provider | Template URL |
|---|---|
| Bitbucket | `$1/$2/$3/pull-requests/new?source=$2/$3::$4&dest=$5/$6::$8` |
| GitHub | `$1/$5/$6/compare/$8...$2:$4` |
| GitLab | `$1/$2/$3/-/merge_requests/new?merge_request[source_branch]=$4&merge_request[target_branch]=$8&merge_request[target_project_id]=$7` (the project ID parameter is only included when a Destination Project ID is configured) |

## Pull Request & CI Status Badges

* `gitnext.integrations.pullRequestStatus.enabled` (default: `true`) displays open Pull Request / Merge Request numbers (`#123`) and CI check statuses (`✓` success, `✕` failure, `●` pending) beside local branch pills on the graph, and powers `GitNext: Checkout Pull Request...`.
* Supported hosting providers (detected automatically from your repository's `origin` or first remote URL): **GitHub** (including GitHub Enterprise), **GitLab** (including self-hosted instances), **Gitea / Forgejo / Codeberg**, **Bitbucket Cloud** (`bitbucket.org`), and **Azure DevOps** (`dev.azure.com` / `*.visualstudio.com`).
* For private repositories or higher API rate limits, store a Personal Access Token per domain via **"Set Token…"** in GitNext's Settings panel or `"GitNext: Set Git Hosting Token for PR & CI Badges..."` (stored in Visual Studio Code's Secret Storage, never in settings; Bitbucket App Passwords can be entered as `username:app_password`). Clear a stored token at any time with **"Clear Token"** or `"GitNext: Clear Git Hosting Token"`.
