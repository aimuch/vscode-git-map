import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { fetchProviderModels, getDirectAiConfigForTask, getHost, loadAiSettingsSnapshot, onDidChangeAiApiKey } from './aiProviders';
import { AvatarManager } from './avatarManager';
import { getConfig } from './config';
import { DataSource, GitConfigKey } from './dataSource';
import { DiffSide, encodeDiffDocUri } from './diffDocProvider';
import { explainCommit, generateCommitMessage, getLanguageModels } from './explainCommit';
import { ExtensionState } from './extensionState';
import { buildFileIconTheme, findFileIconTheme, getFileIconThemeExtensionPaths, getLanguageFiles } from './fileIconTheme';
import { GitFeatures } from './gitFeatures';
import { handleCompanionMessage } from './gitGraphCompanionRouter';
import { Logger } from './logger';
import { RepoFileWatcher } from './repoFileWatcher';
import { RepoManager } from './repoManager';
import { PanelSyncMachine } from './stateMachines';
import { UndoManager, getUndoManager } from './undoManager';
import { ErrorInfo, GitConfigLocation, GitFileStatus, GitGraphViewInitialState, GitPushBranchMode, GitRepoSet, LoadGitGraphViewTo, MergeActionOn, RebaseActionOn, RequestMessage, ResponseMessage, TabIconColourTheme } from './types';
import { UNABLE_TO_FIND_GIT_MSG, UNCOMMITTED, abbrevCommit, archive, copyFilePathToClipboard, copyToClipboard, createPullRequest, fillScmCommitMessage, getNonce, openExtensionSettings, openExternalUrl, openFile, openFolderInNewWindow, showErrorMessage, syncDiffHideUnchanged, updateExtensionSetting, viewDiff, viewDiffWithWorkingFile, viewFileAtRevision, viewScm } from './utils';
import { Disposable, toDisposable } from './utils/disposable';
import { getL10nBundle, getLanguage, t } from './l10n';

/**
 * The number of times the definition of the file icon theme is read again if it can't be read, and the time (in milliseconds) between them.
 */
const MAX_FILE_ICON_THEME_RETRIES = 5;
const FILE_ICON_THEME_RETRY_DELAY = 2000;

/**
 * The time (in milliseconds) after the definition of the file icon theme changes, before it's read again.
 */
const FILE_ICON_THEME_CHANGE_DELAY = 500;

/**
 * Manages the GitNext View.
 */
export class GitGraphView extends Disposable {
	public static currentPanel: GitGraphView | undefined;

	private readonly panel: vscode.WebviewPanel;
	private readonly extensionPath: string;
	private readonly avatarManager: AvatarManager;
	private readonly dataSource: DataSource;
	private readonly extensionState: ExtensionState;
	private readonly repoFileWatcher: RepoFileWatcher;
	private readonly repoManager: RepoManager;
	private readonly logger: Logger;
	private readonly undoManager: UndoManager;
	private readonly gitFeatures: GitFeatures;
	private readonly retainContextWhenHidden: boolean;
	private explainCancellation: vscode.CancellationTokenSource | null = null;
	private commitMessageCancellation: vscode.CancellationTokenSource | null = null;
	private searchCancellation: vscode.CancellationTokenSource | null = null;
	private readonly panelSync: PanelSyncMachine = new PanelSyncMachine(true);
	private fileIconThemeWatcher: vscode.Disposable | null = null;
	private fileIconThemeWatched: string | null = null; // The path of the definition of the file icon theme that's watched
	private fileIconThemeRetry: NodeJS.Timeout | null = null;
	private fileIconThemeRetries: number = 0;
	private currentRepo: string | null = null;
	private lastHiddenRepo: string | null = null;
	private loadViewTo: LoadGitGraphViewTo = null; // Is used by the next call to getHtmlForWebview, and is then reset to null

	private get isPanelVisible(): boolean {
		return this.panelSync.state.visible;
	}

	private get isGraphViewLoaded(): boolean {
		return this.panelSync.state.loaded;
	}

	private loadRepoInfoRefreshId: number = 0;
	private loadCommitsRefreshId: number = 0;

	/**
	 * If a GitNext View already exists, show and update it. Otherwise, create a GitNext View.
	 * @param extensionPath The absolute file path of the directory containing the extension.
	 * @param dataSource The GitNext DataSource instance.
	 * @param extensionState The GitNext ExtensionState instance.
	 * @param avatarManger The GitNext AvatarManager instance.
	 * @param repoManager The GitNext RepoManager instance.
	 * @param logger The GitNext Logger instance.
	 * @param loadViewTo What to load the view to.
	 */
	public static createOrShow(extensionPath: string, dataSource: DataSource, extensionState: ExtensionState, avatarManager: AvatarManager, repoManager: RepoManager, logger: Logger, loadViewTo: LoadGitGraphViewTo) {
		const column = vscode.window.activeTextEditor ? vscode.window.activeTextEditor.viewColumn : undefined;

		if (GitGraphView.currentPanel) {
			// If GitNext panel already exists
			if (GitGraphView.currentPanel.isPanelVisible) {
				// If the GitNext panel is visible
				if (loadViewTo !== null) {
					GitGraphView.currentPanel.respondLoadRepos(repoManager.getRepos(), loadViewTo);
				}
			} else {
				// If the GitNext panel is not visible
				GitGraphView.currentPanel.loadViewTo = loadViewTo;
			}
			GitGraphView.currentPanel.panel.reveal(column);
		} else {
			// If GitNext panel doesn't already exist
			GitGraphView.currentPanel = new GitGraphView(extensionPath, dataSource, extensionState, avatarManager, repoManager, logger, loadViewTo, column);
		}
	}

	/**
	 * Creates a GitNext View.
	 * @param extensionPath The absolute file path of the directory containing the extension.
	 * @param dataSource The GitNext DataSource instance.
	 * @param extensionState The GitNext ExtensionState instance.
	 * @param avatarManger The GitNext AvatarManager instance.
	 * @param repoManager The GitNext RepoManager instance.
	 * @param logger The GitNext Logger instance.
	 * @param loadViewTo What to load the view to.
	 * @param column The column the view should be loaded in.
	 */
	private constructor(extensionPath: string, dataSource: DataSource, extensionState: ExtensionState, avatarManager: AvatarManager, repoManager: RepoManager, logger: Logger, loadViewTo: LoadGitGraphViewTo, column: vscode.ViewColumn | undefined) {
		super();
		this.extensionPath = extensionPath;
		this.avatarManager = avatarManager;
		this.dataSource = dataSource;
		this.extensionState = extensionState;
		this.repoManager = repoManager;
		this.logger = logger;
		this.loadViewTo = loadViewTo;
		this.undoManager = getUndoManager(dataSource);
		this.gitFeatures = new GitFeatures(dataSource);

		const config = getConfig();
		this.retainContextWhenHidden = config.retainContextWhenHidden;
		this.panel = vscode.window.createWebviewPanel('gitnext', 'GitNext', column || vscode.ViewColumn.One, {
			enableScripts: true,
			localResourceRoots: this.getLocalResourceRoots(extensionPath),
			retainContextWhenHidden: config.retainContextWhenHidden
		});
		this.panel.iconPath = config.tabIconColourTheme === TabIconColourTheme.Colour
			? this.getResourcesUri('webview-icon.svg')
			: {
				light: this.getResourcesUri('webview-icon-light.svg'),
				dark: this.getResourcesUri('webview-icon-dark.svg')
			};


		this.registerDisposables(
			// Dispose GitNext View resources when disposed
			toDisposable(() => {
				GitGraphView.currentPanel = undefined;
				this.cancelExplain();
				this.cancelGenerateCommitMessage();
				if (this.searchCancellation !== null) {
					this.searchCancellation.cancel();
					this.searchCancellation.dispose();
					this.searchCancellation = null;
				}
				this.repoFileWatcher.stop();
				this.watchFileIconTheme(null);
				if (this.fileIconThemeRetry !== null) clearTimeout(this.fileIconThemeRetry);
			}),

			// Dispose this GitNext View when the Webview Panel is disposed
			this.panel.onDidDispose(() => this.dispose()),

			// Register a callback that is called when the view is shown or hidden
			this.panel.onDidChangeViewState(() => {
				if (this.panel.visible !== this.isPanelVisible) {
					if (this.panel.visible) {
						const repos = this.repoManager.getRepos();
						const dirty = this.panelSync.consumeDirty();
						if (this.retainContextWhenHidden && this.isGraphViewLoaded && this.panel.webview.html !== '' && dirty.kind !== 'full' && Object.keys(repos).length > 0) {
							const loadViewTo = this.loadViewTo;
							this.loadViewTo = null;
							if (this.lastHiddenRepo !== null && typeof repos[this.lastHiddenRepo] !== 'undefined') {
								this.currentRepo = this.lastHiddenRepo;
								this.repoFileWatcher.start(this.currentRepo);
							}
							if (dirty.kind === 'partial' && dirty.ai) {
								void this.sendAiState();
							}
							if (dirty.kind === 'partial' && dirty.cdv) {
								this.sendCdvConfig();
							}
							this.respondLoadRepos(repos, loadViewTo);
							if (loadViewTo === null) this.sendMessage({ command: 'refresh' });
						} else {
							this.update();
						}
					} else {
						this.lastHiddenRepo = this.currentRepo;
						this.currentRepo = null;
						this.repoFileWatcher.stop();
					}
					this.panelSync.setVisible(this.panel.visible);
				}
			}),

			// Re-render the view when the appearance of the graph or language is changed; sync AI settings in place so open drawers stay open
			vscode.workspace.onDidChangeConfiguration((event) => {
				if (
					event.affectsConfiguration('gitnext.graph.colourPreset') ||
					event.affectsConfiguration('gitnext.graph.colours') ||
					event.affectsConfiguration('gitnext.graph.minimap') ||
					event.affectsConfiguration('gitnext.graph.style') ||
					event.affectsConfiguration('gitnext.graph.density') ||
					event.affectsConfiguration('gitnext.graph.freezeColumnHeaders') ||
					event.affectsConfiguration('gitnext.graph.freezeFooter') ||
					event.affectsConfiguration('gitnext.graph.nodeStyle') ||
					event.affectsConfiguration('gitnext.graph.scrollMarkers') ||
					event.affectsConfiguration('gitnext.graph.showGhostRefsOnRowHover') ||
					event.affectsConfiguration('gitnext.graph.multiselect') ||
					event.affectsConfiguration('gitnext.graph.followTerminal') ||
					event.affectsConfiguration('gitnext.graph.overviewBar') ||
					event.affectsConfiguration('gitnext.graph.maxVisibleRefsPerCommit') ||
					event.affectsConfiguration('gitnext.graph.shortcuts') ||
					event.affectsConfiguration('gitnext.agents') ||
					event.affectsConfiguration('gitnext.autolinks') ||
					event.affectsConfiguration('gitnext.remotes') ||
					event.affectsConfiguration('gitnext.startWork') ||
					event.affectsConfiguration('gitnext.terminalLinks') ||
					event.affectsConfiguration('gitnext.launchpad') ||
					event.affectsConfiguration('gitnext.views') ||
					event.affectsConfiguration('gitnext.blame') ||
					event.affectsConfiguration('gitnext.codeLens') ||
					event.affectsConfiguration('gitnext.hovers') ||
					event.affectsConfiguration('gitnext.changes') ||
					event.affectsConfiguration('gitnext.heatmap') ||
					event.affectsConfiguration('gitnext.mode') ||
					event.affectsConfiguration('gitnext.graph.showUpstreamStatus') ||
					event.affectsConfiguration('gitnext.fileBlame') ||
					event.affectsConfiguration('gitnext.fileChanges') ||
					event.affectsConfiguration('gitnext.fileHeatmap') ||
					event.affectsConfiguration('gitnext.defaultDateStyle') ||
					event.affectsConfiguration('gitnext.modes') ||
					event.affectsConfiguration('gitnext.language')
				) {
					if (this.panel.visible) {
						this.update();
					} else {
						this.panelSync.markFullDirty();
					}
				} else if (event.affectsConfiguration('gitnext.ai')) {
					if (this.panel.visible && this.isGraphViewLoaded) {
						void this.sendAiState();
					} else {
						this.panelSync.markAiDirty();
					}
				} else if (event.affectsConfiguration('gitnext.commitDetailsView.actions') || event.affectsConfiguration('gitnext.commitDetailsView.fileView') || event.affectsConfiguration('gitnext.commitRow') || event.affectsConfiguration('gitnext.diff.hideUnchangedRegions') || event.affectsConfiguration('diffEditor.hideUnchangedRegions.enabled') || event.affectsConfiguration('gitnext.integrations.pullRequestStatus.enabled')) {
					if (this.panel.visible && this.isGraphViewLoaded) {
						this.sendCdvConfig();
					} else {
						this.panelSync.markCdvDirty();
					}
				} else if (this.panel.visible && this.isGraphViewLoaded && event.affectsConfiguration('workbench.iconTheme')) {
					this.fileIconThemeRetries = 0;
					this.sendFileIconTheme();
				}
			}),

			// Refresh the AI settings & available language models when an AI API key is stored or cleared
			onDidChangeAiApiKey(() => {
				if (this.panel.visible && this.isGraphViewLoaded) {
					void this.sendAiState();
				} else {
					this.panelSync.markAiDirty();
				}
			}),

			// Subscribe to events triggered when a repository is added or deleted from GitNext
			repoManager.onDidChangeRepos((event) => {
				if (!this.panel.visible) {
					if (event.loadRepo !== null) this.loadViewTo = { repo: event.loadRepo };
					if ((event.numRepos === 0 && this.isGraphViewLoaded) || (event.numRepos > 0 && !this.isGraphViewLoaded)) {
						this.panelSync.markFullDirty();
					}
					return;
				}
				const loadViewTo = event.loadRepo !== null ? { repo: event.loadRepo } : null;
				if ((event.numRepos === 0 && this.isGraphViewLoaded) || (event.numRepos > 0 && !this.isGraphViewLoaded)) {
					this.loadViewTo = loadViewTo;
					this.update();
				} else {
					this.respondLoadRepos(event.repos, loadViewTo);
				}
			}),

			// Subscribe to events triggered when an avatar is available
			avatarManager.onAvatar((event) => {
				this.sendMessage({
					command: 'fetchAvatar',
					email: event.email,
					image: event.image
				});
			}),

			// Respond to messages sent from the Webview
			this.panel.webview.onDidReceiveMessage((msg) => this.respondToMessage(msg)),

			// Dispose the Webview Panel when disposed
			this.panel
		);

		// Instantiate a RepoFileWatcher that watches for file changes in the repository currently open in the GitNext View
		this.repoFileWatcher = new RepoFileWatcher(logger, (changedPaths) => {
			if (!this.panel.visible) return;
			const repo = this.currentRepo;
			if (changedPaths === null || repo === null) {
				this.sendMessage({ command: 'refresh' });
				return;
			}
			// Changes that are only to files ignored by Git (e.g. the output of a build) don't change anything the view shows
			this.dataSource.areAllIgnored(repo, changedPaths).then((ignored) => {
				if (!ignored && this.panel.visible) this.sendMessage({ command: 'refresh' });
			});
		});

		// Render the content of the Webview
		this.update();

		this.logger.log('Created GitNext View' + (loadViewTo !== null ? ' (active repo: ' + loadViewTo.repo + ')' : ''));
	}

	/**
	 * Respond to a message sent from the front-end.
	 * @param msg The message that was received.
	 */
	private async respondToMessage(msg: RequestMessage) {
		this.repoFileWatcher.mute();
		try {
			await this.processMessage(msg);
		} catch (error) {
			// The front-end doesn't receive a response, so the error is shown here (otherwise it would only be an unhandled rejection)
			const reason = error instanceof Error ? error.message : String(error);
			this.logger.logError('Unable to process the "' + msg.command + '" message from the GitNext View: ' + reason);
			showErrorMessage(t('An unexpected error occurred while running the command "{0}".', msg.command) + ' ' + reason);
		} finally {
			this.repoFileWatcher.unmute();
		}
	}

	/**
	 * Process a message sent from the front-end (responding to it, if it has a response).
	 * @param msg The message that was received.
	 */
	private async processMessage(msg: RequestMessage) {
		let errorInfos: ErrorInfo[];

		switch (msg.command) {
			case 'addRemote':
				this.sendMessage({
					command: 'addRemote',
					error: await this.dataSource.addRemote(msg.repo, msg.name, msg.url, msg.pushUrl, msg.fetch)
				});
				break;
			case 'addTag':
				errorInfos = [await this.undoManager.trackCreateRef(msg.repo, t('Add Tag "{0}"', msg.tagName), 'refs/tags/' + msg.tagName, () => this.dataSource.addTag(msg.repo, msg.tagName, msg.commitHash, msg.type, msg.message, msg.force), (error) => error === null)];
				if (errorInfos[0] === null && msg.pushToRemote !== null) {
					errorInfos.push(...await this.dataSource.pushTag(msg.repo, msg.tagName, [msg.pushToRemote], msg.commitHash, msg.pushSkipRemoteCheck));
				}
				this.sendMessage({
					command: 'addTag',
					repo: msg.repo,
					tagName: msg.tagName,
					pushToRemote: msg.pushToRemote,
					commitHash: msg.commitHash,
					errors: errorInfos
				});
				break;
			case 'applyStash':
				this.sendMessage({
					command: 'applyStash',
					error: await this.dataSource.applyStash(msg.repo, msg.selector, msg.reinstateIndex)
				});
				break;
			case 'branchFromStash':
				this.sendMessage({
					command: 'branchFromStash',
					error: await this.dataSource.branchFromStash(msg.repo, msg.selector, msg.branchName)
				});
				break;
			case 'checkoutBranch':
				errorInfos = await this.undoManager.trackHead(msg.repo, t('Checkout "{0}"', msg.branchName), async () => {
					const errors = [await this.dataSource.checkoutBranch(msg.repo, msg.branchName, msg.remoteBranch)];
					if (errors[0] === null && msg.pullAfterwards !== null) {
						errors.push(await this.dataSource.pullBranch(msg.repo, msg.pullAfterwards.branchName, msg.pullAfterwards.remote, msg.pullAfterwards.createNewCommit, msg.pullAfterwards.squash));
					}
					return errors;
				}, (errors) => errors[0] === null);
				this.sendMessage({
					command: 'checkoutBranch',
					pullAfterwards: msg.pullAfterwards,
					errors: errorInfos
				});
				break;
			case 'checkoutCommit':
				this.sendMessage({
					command: 'checkoutCommit',
					error: await this.undoManager.trackHead(msg.repo, t('Checkout "{0}"', abbrevCommit(msg.commitHash)), () => this.dataSource.checkoutCommit(msg.repo, msg.commitHash), (error) => error === null)
				});
				break;
			case 'cherrypickCommit':
				errorInfos = [await this.undoManager.trackHead(msg.repo, t('Cherry Pick "{0}"', abbrevCommit(msg.commitHash)), () => this.dataSource.cherrypickCommit(msg.repo, msg.commitHash, msg.parentIndex, msg.recordOrigin, msg.noCommit), (error) => error === null)];
				if (errorInfos[0] === null && msg.noCommit) {
					errorInfos.push(await viewScm());
				}
				this.sendMessage({ command: 'cherrypickCommit', errors: errorInfos });
				break;
			case 'cherrypickCommits':
				errorInfos = [await this.undoManager.trackHead(msg.repo, t('Cherry Pick {0} Commits', msg.commitHashes.length), () => this.dataSource.cherrypickCommits(msg.repo, msg.commitHashes, msg.recordOrigin, msg.noCommit), (error) => error === null)];
				if (errorInfos[0] === null && msg.noCommit) {
					errorInfos.push(await viewScm());
				}
				this.sendMessage({ command: 'cherrypickCommits', errors: errorInfos });
				break;
			case 'cleanUntrackedFiles':
				this.sendMessage({
					command: 'cleanUntrackedFiles',
					error: await this.dataSource.cleanUntrackedFiles(msg.repo, msg.directories)
				});
				break;
			case 'commitDetails':
				let data = await Promise.all([
					msg.commitHash === UNCOMMITTED
						? this.dataSource.getUncommittedDetails(msg.repo)
						: msg.stash === null
							? this.dataSource.getCommitDetails(msg.repo, msg.commitHash, msg.hasParents)
							: this.dataSource.getStashDetails(msg.repo, msg.commitHash, msg.stash),
					msg.avatarEmail !== null ? this.avatarManager.getAvatarImage(msg.avatarEmail) : Promise.resolve(null)
				]);
				this.sendMessage({
					command: 'commitDetails',
					...data[0],
					avatar: data[1],
					codeReview: msg.commitHash !== UNCOMMITTED ? this.extensionState.getCodeReview(msg.repo, msg.commitHash) : null,
					refresh: msg.refresh
				});
				break;
			case 'compareCommits':
				this.sendMessage({
					command: 'compareCommits',
					commitHash: msg.commitHash,
					compareWithHash: msg.compareWithHash,
					...await this.dataSource.getCommitComparison(msg.repo, msg.fromHash, msg.toHash),
					codeReview: msg.toHash !== UNCOMMITTED ? this.extensionState.getCodeReview(msg.repo, msg.fromHash + '-' + msg.toHash) : null,
					refresh: msg.refresh
				});
				break;
			case 'copyFilePath':
				this.sendMessage({
					command: 'copyFilePath',
					error: await copyFilePathToClipboard(msg.repo, msg.filePath, msg.absolute)
				});
				break;
			case 'copyToClipboard':
				this.sendMessage({
					command: 'copyToClipboard',
					type: msg.type,
					error: await copyToClipboard(msg.data)
				});
				break;
			case 'createArchive':
				this.sendMessage({
					command: 'createArchive',
					error: await archive(msg.repo, msg.ref, this.dataSource)
				});
				break;
			case 'createBranch':
				this.sendMessage({
					command: 'createBranch',
					errors: await this.undoManager.trackCreateRef(msg.repo, t('Create Branch "{0}"', msg.branchName), 'refs/heads/' + msg.branchName, () => this.dataSource.createBranch(msg.repo, msg.branchName, msg.commitHash, msg.checkout, msg.force), (errors) => errors[0] === null)
				});
				break;
			case 'createPullRequest':
				errorInfos = [msg.push ? await this.dataSource.pushBranch(msg.repo, msg.sourceBranch, msg.sourceRemote, true, GitPushBranchMode.Normal) : null];
				if (errorInfos[0] === null) {
					errorInfos.push(await createPullRequest(msg.config, msg.sourceOwner, msg.sourceRepo, msg.sourceBranch));
				}
				this.sendMessage({
					command: 'createPullRequest',
					push: msg.push,
					errors: errorInfos
				});
				break;
			case 'deleteBranch':
				errorInfos = [await this.undoManager.trackDeleteRef(msg.repo, t('Delete Branch "{0}"', msg.branchName), 'refs/heads/' + msg.branchName, () => this.dataSource.deleteBranch(msg.repo, msg.branchName, msg.forceDelete), (error) => error === null)];
				if (errorInfos[0] === null) {
					for (let i = 0; i < msg.deleteOnRemotes.length; i++) {
						errorInfos.push(await this.dataSource.deleteRemoteBranch(msg.repo, msg.branchName, msg.deleteOnRemotes[i]));
					}
				}
				this.sendMessage({
					command: 'deleteBranch',
					repo: msg.repo,
					branchName: msg.branchName,
					deleteOnRemotes: msg.deleteOnRemotes,
					errors: errorInfos
				});
				break;
			case 'deleteRemote':
				this.sendMessage({
					command: 'deleteRemote',
					error: await this.dataSource.deleteRemote(msg.repo, msg.name)
				});
				break;
			case 'deleteRemoteBranch':
				this.sendMessage({
					command: 'deleteRemoteBranch',
					error: await this.dataSource.deleteRemoteBranch(msg.repo, msg.branchName, msg.remote)
				});
				break;
			case 'deleteTag':
				this.sendMessage({
					command: 'deleteTag',
					error: await this.undoManager.trackDeleteRef(msg.repo, t('Delete Tag "{0}"', msg.tagName), 'refs/tags/' + msg.tagName, () => this.dataSource.deleteTag(msg.repo, msg.tagName, msg.deleteOnRemote), (error) => error === null)
				});
				break;
			case 'deleteUserDetails':
				errorInfos = [];
				if (msg.name) {
					errorInfos.push(await this.dataSource.unsetConfigValue(msg.repo, GitConfigKey.UserName, msg.location));
				}
				if (msg.email) {
					errorInfos.push(await this.dataSource.unsetConfigValue(msg.repo, GitConfigKey.UserEmail, msg.location));
				}
				this.sendMessage({
					command: 'deleteUserDetails',
					errors: errorInfos
				});
				break;
			case 'dropCommit':
				this.sendMessage({
					command: 'dropCommit',
					error: await this.undoManager.trackHead(msg.repo, t('Drop "{0}"', abbrevCommit(msg.commitHash)), () => this.dataSource.dropCommit(msg.repo, msg.commitHash), (error) => error === null)
				});
				break;
			case 'dropStash':
				this.sendMessage({
					command: 'dropStash',
					error: await this.undoManager.trackDropStash(msg.repo, t('Drop Stash "{0}"', msg.selector.replace(/^refs\//, '')), msg.selector, () => this.dataSource.dropStash(msg.repo, msg.selector))
				});
				break;
			case 'editRemote':
				this.sendMessage({
					command: 'editRemote',
					error: await this.dataSource.editRemote(msg.repo, msg.nameOld, msg.nameNew, msg.urlOld, msg.urlNew, msg.pushUrlOld, msg.pushUrlNew)
				});
				break;
			case 'editUserDetails':
				errorInfos = [
					await this.dataSource.setConfigValue(msg.repo, GitConfigKey.UserName, msg.name, msg.location),
					await this.dataSource.setConfigValue(msg.repo, GitConfigKey.UserEmail, msg.email, msg.location)
				];
				if (errorInfos[0] === null && errorInfos[1] === null) {
					if (msg.deleteLocalName) {
						errorInfos.push(await this.dataSource.unsetConfigValue(msg.repo, GitConfigKey.UserName, GitConfigLocation.Local));
					}
					if (msg.deleteLocalEmail) {
						errorInfos.push(await this.dataSource.unsetConfigValue(msg.repo, GitConfigKey.UserEmail, GitConfigLocation.Local));
					}
				}
				this.sendMessage({
					command: 'editUserDetails',
					errors: errorInfos
				});
				break;
			case 'endCodeReview':
				this.extensionState.endCodeReview(msg.repo, msg.id);
				break;
			case 'exportRepoConfig':
				this.sendMessage({
					command: 'exportRepoConfig',
					error: await this.repoManager.exportRepoConfig(msg.repo)
				});
				break;
			case 'fetch':
				this.sendMessage({
					command: 'fetch',
					error: await this.dataSource.fetch(msg.repo, msg.name, msg.prune, msg.pruneTags)
				});
				break;
			case 'fetchAvatar':
				this.avatarManager.fetchAvatarImage(msg.email, msg.repo, msg.remote, msg.commits);
				break;
			case 'fetchIntoLocalBranch':
				this.sendMessage({
					command: 'fetchIntoLocalBranch',
					error: await this.dataSource.fetchIntoLocalBranch(msg.repo, msg.remote, msg.remoteBranch, msg.localBranch, msg.force)
				});
				break;
			case 'loadCommits':
				this.loadCommitsRefreshId = msg.refreshId;
				this.sendMessage({
					command: 'loadCommits',
					refreshId: msg.refreshId,
					onlyFollowFirstParent: msg.onlyFollowFirstParent,
					...await this.dataSource.getCommits(msg.repo, msg.branches, msg.maxCommits, msg.showTags, msg.showRemoteBranches, msg.includeCommitsMentionedByReflogs, msg.onlyFollowFirstParent, msg.commitOrdering, msg.remotes, msg.hideRemotes, msg.stashes, msg.authors, typeof msg.filePath === 'string' ? msg.filePath : null, typeof msg.filePath === 'string' && msg.lineRange ? msg.lineRange : null)
				});
				break;
			case 'loadConfig':
				this.sendMessage({
					command: 'loadConfig',
					repo: msg.repo,
					...await this.dataSource.getConfig(msg.repo, msg.remotes)
				});
				break;
			case 'loadRepoInfo':
				this.loadRepoInfoRefreshId = msg.refreshId;
				let repoInfo = await this.dataSource.getRepoInfo(msg.repo, msg.showRemoteBranches, msg.showStashes, msg.hideRemotes), isRepo = true;
				if (repoInfo.error) {
					// If an error occurred, check to make sure the repo still exists
					isRepo = (await this.dataSource.repoRoot(msg.repo)) !== null;
					if (!isRepo) repoInfo.error = null; // If the error is caused by the repo no longer existing, clear the error message
				}
				this.sendMessage({
					command: 'loadRepoInfo',
					refreshId: msg.refreshId,
					...repoInfo,
					isRepo: isRepo,
					undo: this.undoManager.getUndo(msg.repo)
				});
				if (msg.repo !== this.currentRepo) {
					if (this.currentRepo !== null) {
						this.cancelExplain();
						this.cancelGenerateCommitMessage();
					}
					this.currentRepo = msg.repo;
					this.extensionState.setLastActiveRepo(msg.repo);
					this.repoFileWatcher.start(msg.repo);
				}
				break;
			case 'searchCommits': {
				if (this.searchCancellation !== null) {
					this.searchCancellation.cancel();
					this.searchCancellation.dispose();
				}
				const cancellation = this.searchCancellation = new vscode.CancellationTokenSource();
				try {
					const searchResult = await this.dataSource.searchCommits(msg.repo, msg.files, msg.changes, msg.isRegex, msg.isCaseSensitive, msg.since, cancellation.token);
					if (!cancellation.token.isCancellationRequested) {
						this.sendMessage({
							command: 'searchCommits',
							id: msg.id,
							...searchResult
						});
					}
				} finally {
					cancellation.dispose();
					if (this.searchCancellation === cancellation) this.searchCancellation = null;
				}
				break;
			}
			case 'loadCommitStats':
				this.sendMessage({
					command: 'loadCommitStats',
					...await this.dataSource.getCommitStats(msg.repo, msg.hashes)
				});
				break;
			case 'loadFileDiff':
				this.sendMessage({
					command: 'loadFileDiff',
					commitHash: msg.commitHash,
					filePath: msg.newFilePath,
					...await this.dataSource.getFileDiff(msg.repo, msg.commitHash, msg.parentHash, msg.oldFilePath, msg.newFilePath)
				});
				break;
			case 'loadStashStats':
				this.sendMessage({
					command: 'loadStashStats',
					...await this.dataSource.getStashStats(msg.repo, msg.stashes)
				});
				break;
			case 'loadFileIconTheme':
				this.sendFileIconTheme();
				break;
			case 'loadRepos':
				if (!msg.check || !await this.repoManager.checkReposExist()) {
					// If not required to check repos, or no changes were found when checking, respond with repos
					this.respondLoadRepos(this.repoManager.getRepos(), null);
				}
				break;
			case 'merge':
				this.sendMessage({
					command: 'merge',
					actionOn: msg.actionOn,
					error: await this.undoManager.trackHead(msg.repo, t('Merge "{0}"', msg.actionOn === MergeActionOn.Commit ? abbrevCommit(msg.obj) : msg.obj), () => this.dataSource.merge(msg.repo, msg.obj, msg.actionOn, msg.createNewCommit, msg.squash, msg.noCommit), (error) => error === null)
				});
				break;
			case 'navigateEditorHistory':
				if (vscode.workspace.getConfiguration('workbench.editor').get<boolean>('mouseBackForwardToNavigate', true)) {
					vscode.commands.executeCommand(msg.forward ? 'workbench.action.navigateForward' : 'workbench.action.navigateBack').then(() => { }, () => { });
				}
				break;
			case 'openExtensionSettings':
				this.sendMessage({
					command: 'openExtensionSettings',
					error: await openExtensionSettings()
				});
				break;
			case 'updateExtensionSetting':
				this.sendMessage({
					command: 'updateExtensionSetting',
					error: await updateExtensionSetting(msg.key, msg.value)
				});
				break;
			case 'openExternalDirDiff':
				this.sendMessage({
					command: 'openExternalDirDiff',
					error: await this.dataSource.openExternalDirDiff(msg.repo, msg.fromHash, msg.toHash, msg.isGui)
				});
				break;
			case 'openExternalUrl':
				this.sendMessage({
					command: 'openExternalUrl',
					error: await openExternalUrl(msg.url)
				});
				break;
			case 'openFile':
				this.sendMessage({
					command: 'openFile',
					error: await openFile(msg.repo, msg.filePath, msg.hash, this.dataSource)
				});
				break;
			case 'openTerminal':
				this.sendMessage({
					command: 'openTerminal',
					error: await this.dataSource.openGitTerminal(msg.repo, null, msg.name)
				});
				break;
			case 'popStash':
				this.sendMessage({
					command: 'popStash',
					error: await this.dataSource.popStash(msg.repo, msg.selector, msg.reinstateIndex)
				});
				break;
			case 'pruneRemote':
				this.sendMessage({
					command: 'pruneRemote',
					error: await this.dataSource.pruneRemote(msg.repo, msg.name)
				});
				break;
			case 'pullBranch':
				this.sendMessage({
					command: 'pullBranch',
					error: await this.undoManager.trackHead(msg.repo, t('Pull "{0}"', msg.remote + '/' + msg.branchName), () => this.dataSource.pullBranch(msg.repo, msg.branchName, msg.remote, msg.createNewCommit, msg.squash), (error) => error === null)
				});
				break;
			case 'pushBranch':
				this.sendMessage({
					command: 'pushBranch',
					willUpdateBranchConfig: msg.willUpdateBranchConfig,
					errors: await this.dataSource.pushBranchToMultipleRemotes(msg.repo, msg.branchName, msg.remotes, msg.setUpstream, msg.mode)
				});
				break;
			case 'pushStash':
				this.sendMessage({
					command: 'pushStash',
					error: await this.dataSource.pushStash(msg.repo, msg.message, msg.includeUntracked, msg.paths, msg.onlyStaged)
				});
				break;
			case 'pushTag':
				this.sendMessage({
					command: 'pushTag',
					repo: msg.repo,
					tagName: msg.tagName,
					remotes: msg.remotes,
					commitHash: msg.commitHash,
					errors: await this.dataSource.pushTag(msg.repo, msg.tagName, msg.remotes, msg.commitHash, msg.skipRemoteCheck)
				});
				break;
			case 'rebase':
				this.sendMessage({
					command: 'rebase',
					actionOn: msg.actionOn,
					interactive: msg.interactive,
					error: msg.interactive
						? await this.dataSource.rebase(msg.repo, msg.obj, msg.actionOn, msg.ignoreDate, msg.interactive)
						: await this.undoManager.trackHead(msg.repo, t('Rebase on "{0}"', msg.actionOn === RebaseActionOn.Commit ? abbrevCommit(msg.obj) : msg.obj), () => this.dataSource.rebase(msg.repo, msg.obj, msg.actionOn, msg.ignoreDate, msg.interactive), (error) => error === null)
				});
				break;
			case 'renameBranch':
				this.sendMessage({
					command: 'renameBranch',
					error: await this.undoManager.trackRenameBranch(msg.repo, t('Rename Branch "{0}"', msg.oldName), msg.oldName, msg.newName, () => this.dataSource.renameBranch(msg.repo, msg.oldName, msg.newName))
				});
				break;
			case 'removeFilesFromHistory':
				// The command asks for confirmation itself (it isn't awaited, as it takes as long as its dialogs are open)
				vscode.commands.executeCommand('gitnext.removeFilesFromHistory', { repo: msg.repo, paths: msg.filePaths }).then(() => { }, () => { });
				break;
			case 'rescanForRepos':
				if (!(await this.repoManager.searchWorkspaceForRepos())) {
					showErrorMessage(t('No Git repositories were found in the current workspace.'));
				}
				break;
			case 'resetFileToRevision':
				this.sendMessage({
					command: 'resetFileToRevision',
					error: await this.dataSource.resetFileToRevision(msg.repo, msg.commitHash, msg.filePath)
				});
				break;
			case 'resetToCommit':
				this.sendMessage({
					command: 'resetToCommit',
					error: await this.undoManager.trackHead(msg.repo, t('Reset to "{0}"', abbrevCommit(msg.commit)), () => this.dataSource.resetToCommit(msg.repo, msg.commit, msg.resetMode), (error) => error === null)
				});
				break;
			case 'revertCommit':
				this.sendMessage({
					command: 'revertCommit',
					error: await this.undoManager.trackHead(msg.repo, t('Revert "{0}"', abbrevCommit(msg.commitHash)), () => this.dataSource.revertCommit(msg.repo, msg.commitHash, msg.parentIndex), (error) => error === null)
				});
				break;
			case 'setGlobalViewState':
				this.sendMessage({
					command: 'setGlobalViewState',
					error: await this.extensionState.setGlobalViewState(msg.state)
				});
				break;
			case 'setRepoState':
				this.repoManager.setRepoState(msg.repo, msg.state);
				break;
			case 'setWorkspaceViewState':
				this.sendMessage({
					command: 'setWorkspaceViewState',
					error: await this.extensionState.setWorkspaceViewState(msg.state)
				});
				break;
			case 'showErrorMessage':
				showErrorMessage(msg.message);
				break;
			case 'startCodeReview':
				this.sendMessage({
					command: 'startCodeReview',
					commitHash: msg.commitHash,
					compareWithHash: msg.compareWithHash,
					...await this.extensionState.startCodeReview(msg.repo, msg.id, msg.files, msg.lastViewedFile)
				});
				break;
			case 'tagDetails':
				this.sendMessage({
					command: 'tagDetails',
					tagName: msg.tagName,
					commitHash: msg.commitHash,
					...await this.dataSource.getTagDetails(msg.repo, msg.tagName)
				});
				break;
			case 'updateCodeReview':
				this.sendMessage({
					command: 'updateCodeReview',
					error: await this.extensionState.updateCodeReview(msg.repo, msg.id, msg.remainingFiles, msg.lastViewedFile)
				});
				break;
			case 'viewDiff':
				this.sendMessage({
					command: 'viewDiff',
					error: typeof msg.onlyChanges === 'boolean'
						? await viewDiff(msg.repo, msg.fromHash, msg.toHash, msg.oldFilePath, msg.newFilePath, msg.type, null, msg.onlyChanges)
						: await viewDiff(msg.repo, msg.fromHash, msg.toHash, msg.oldFilePath, msg.newFilePath, msg.type)
				});
				break;
			case 'viewDiffWithWorkingFile':
				this.sendMessage({
					command: 'viewDiffWithWorkingFile',
					error: await viewDiffWithWorkingFile(msg.repo, msg.hash, msg.filePath, this.dataSource)
				});
				break;
			case 'viewFileAtRevision':
				this.sendMessage({
					command: 'viewFileAtRevision',
					error: await viewFileAtRevision(msg.repo, msg.hash, msg.filePath)
				});
				break;
			case 'loadWorktrees':
				this.sendMessage({
					command: 'loadWorktrees',
					repo: msg.repo,
					...await this.dataSource.getWorktrees(msg.repo)
				});
				break;
			case 'addWorktree':
				errorInfos = [await this.dataSource.addWorktree(msg.repo, msg.path, msg.ref, msg.newBranch)];
				if (errorInfos[0] === null && msg.open) {
					errorInfos.push(await openFolderInNewWindow(msg.path));
				}
				this.sendMessage({ command: 'addWorktree', errors: errorInfos });
				break;
			case 'removeWorktree':
				this.sendMessage({
					command: 'removeWorktree',
					error: await this.dataSource.removeWorktree(msg.repo, msg.path, msg.force)
				});
				break;
			case 'pruneWorktrees':
				this.sendMessage({
					command: 'pruneWorktrees',
					error: await this.dataSource.pruneWorktrees(msg.repo)
				});
				break;
			case 'openWorktree':
				this.sendMessage({
					command: 'openWorktree',
					error: await openFolderInNewWindow(msg.path)
				});
				break;
			case 'loadRebaseCommits':
				this.sendMessage({
					command: 'loadRebaseCommits',
					base: msg.base,
					...await this.dataSource.getRebaseCommits(msg.repo, msg.base)
				});
				break;
			case 'rebaseInteractive':
				this.sendMessage({
					command: 'rebaseInteractive',
					error: await this.undoManager.trackHead(msg.repo, t('Rebase on "{0}"', /^[0-9a-f]{40,64}$/.test(msg.base) ? abbrevCommit(msg.base) : msg.base), () => this.dataSource.rebaseInteractive(msg.repo, msg.base, msg.todo), (error) => error === null)
				});
				break;
			case 'loadOperationInProgress':
				this.sendMessage({
					command: 'loadOperationInProgress',
					repo: msg.repo,
					operation: await this.dataSource.getOperationInProgress(msg.repo)
				});
				break;
			case 'controlOperation':
				this.sendMessage({
					command: 'controlOperation',
					action: msg.action,
					error: await this.dataSource.controlOperation(msg.repo, msg.operation, msg.action)
				});
				break;
			case 'undo':
				this.sendMessage({
					command: 'undo',
					error: await this.undoManager.undo(msg.repo)
				});
				break;
			case 'viewScm':
				this.sendMessage({
					command: 'viewScm',
					error: await viewScm()
				});
				break;
			default:
				await this.processFeatureMessage(msg);
		}
	}

	/**
	 * Process a message of the features added by GitNext: comparing branches, cleaning up branches, rewriting the latest commits,
	 * bisecting, patches, stashing parts of the uncommitted changes, the visual history of a file, and explaining commits.
	 * @param msg The message that was received.
	 */
	private async processFeatureMessage(msg: RequestMessage) {
		const signCommits = getConfig().signCommits;
		switch (msg.command) {
			case 'compareBranches': {
				const result = await this.gitFeatures.compareBranches(msg.repo, msg.left, msg.right);
				let fileChanges: ReadonlyArray<any> = [], error = result.error;
				if (result.comparison !== null) {
					// The changes of the left branch since it diverged from the right branch (what merging it would bring in)
					const from = msg.fromMergeBase !== false && result.comparison.mergeBase !== null ? result.comparison.mergeBase : result.comparison.rightHash;
					const comparison = await this.dataSource.getCommitComparison(msg.repo, from, result.comparison.leftHash);
					fileChanges = comparison.fileChanges;
					error = comparison.error;
				}
				this.sendMessage({ command: 'compareBranches', comparison: result.comparison, fileChanges: <any>fileChanges, error: error });
				break;
			}
			case 'openAllChanges':
				this.sendMessage({ command: 'openAllChanges', error: await this.openAllChanges(msg.repo, msg.title, msg.fromHash, msg.toHash, msg.fileChanges) });
				break;
			case 'loadBranchCleanup': {
				const result = await this.gitFeatures.getBranchCleanupCandidates(msg.repo);
				this.sendMessage({ command: 'loadBranchCleanup', repo: msg.repo, defaultBranch: result.defaultBranch, candidates: result.candidates, error: result.error });
				break;
			}
			case 'predictRebaseConflicts': {
				const result = await this.gitFeatures.predictRebaseConflicts(msg.repo, msg.base, msg.todo);
				this.sendMessage({ command: 'predictRebaseConflicts', base: msg.base, requestId: msg.requestId, results: result.results, unsupported: result.unsupported, error: result.error });
				break;
			}
			case 'loadMergeTargetStatus': {
				const result = await this.gitFeatures.getMergeTargetStatus(msg.repo, msg.branch);
				this.sendMessage({ command: 'loadMergeTargetStatus', repo: msg.repo, branch: msg.branch, status: result.status, error: result.error });
				break;
			}
			case 'setMergeTarget':
				this.sendMessage({ command: 'setMergeTarget', error: await this.gitFeatures.setMergeTarget(msg.repo, msg.branch, msg.target) });
				break;
			case 'deleteBranches': {
				const errors: ErrorInfo[] = [];
				const deletedBranches = new Set<string>();
				let deleted = 0;
				await this.undoManager.trackDeleteBranches(msg.repo, t('Delete {0} Branches', msg.branches.length), msg.branches, async () => {
					for (const branch of msg.branches) {
						const error = await this.dataSource.deleteBranch(msg.repo, branch, true);
						if (error === null) {
							deleted++;
							deletedBranches.add(branch);
						} else {
							errors.push(error);
						}
					}
				});
				for (const remoteBranch of msg.remoteBranches) {
					if (msg.branches.includes(remoteBranch.branch) && !deletedBranches.has(remoteBranch.branch)) continue;
					const error = await this.dataSource.deleteRemoteBranch(msg.repo, remoteBranch.branch, remoteBranch.remote);
					if (error !== null) errors.push(error);
				}
				this.sendMessage({ command: 'deleteBranches', deleted: deleted, errors: errors });
				break;
			}
			case 'loadCommitMessage': {
				const [message, head] = await Promise.all([
					this.gitFeatures.getCommitMessage(msg.repo, msg.commitHash),
					this.gitFeatures.resolveCommit(msg.repo, 'HEAD')
				]);
				const isHead = head !== null && head === msg.commitHash;
				const [pushedTo, wt] = await Promise.all([
					message !== null ? this.gitFeatures.getRemoteBranchContaining(msg.repo, msg.commitHash) : Promise.resolve(null),
					isHead && msg.amendMode ? this.gitFeatures.getWorkingTreeStatus(msg.repo) : Promise.resolve(null)
				]);
				const stagedCount = wt !== null ? wt.files.filter((f) => f.staged).length : 0;
				const unstagedCount = wt !== null ? wt.files.filter((f) => f.unstaged).length : 0;
				this.sendMessage({
					command: 'loadCommitMessage',
					commitHash: msg.commitHash,
					message: message !== null ? message : '',
					pushedTo: pushedTo,
					isHead: isHead,
					stagedCount: stagedCount,
					unstagedCount: unstagedCount,
					amendMode: !!msg.amendMode,
					error: message !== null ? null : t('Unable to read the message of the commit.')
				});
				break;
			}
			case 'editCommitMessage': {
				const amendOpts = {
					includeStaged: !!msg.includeStaged,
					stageAll: !!msg.stageAll,
					resetAuthorDate: !!msg.resetAuthorDate,
					noVerify: !!msg.noVerify
				};
				const isFullAmend = amendOpts.includeStaged || amendOpts.stageAll || amendOpts.resetAuthorDate || amendOpts.noVerify;
				this.sendMessage({
					command: 'editCommitMessage',
					error: await this.undoManager.trackHead(
						msg.repo,
						isFullAmend ? t('Amend Commit "{0}"', abbrevCommit(msg.commitHash)) : t('Edit Message of "{0}"', abbrevCommit(msg.commitHash)),
						() => this.editCommitMessage(msg.repo, msg.commitHash, msg.message, signCommits, amendOpts),
						(error) => error === null,
						amendOpts.includeStaged || amendOpts.stageAll
					)
				});
				break;
			}
			case 'undoCommit':
				this.sendMessage({
					command: 'undoCommit',
					error: await this.undoManager.trackHead(msg.repo, t('Undo Commit'), () => this.gitFeatures.undoCommit(msg.repo, msg.mode), (error) => error === null, msg.mode === 'soft' ? 'soft' : 'mixed')
				});
				break;
			case 'fixupCommit':
				this.sendMessage({
					command: 'fixupCommit',
					error: await this.undoManager.trackHead(msg.repo, t('Fix Up "{0}"', abbrevCommit(msg.commitHash)), () => this.gitFeatures.fixupCommit(msg.repo, msg.commitHash, signCommits), (error) => error === null, true)
				});
				break;
			case 'bisect':
				this.sendMessage({ command: 'bisect', action: msg.action, error: await this.gitFeatures.bisect(msg.repo, msg.action, msg.commitHash, msg.goodRef) });
				break;
			case 'loadBisectState':
				this.sendMessage({ command: 'loadBisectState', repo: msg.repo, state: await this.gitFeatures.getBisectState(msg.repo) });
				break;
			case 'viewBisectLog': {
				const file = await this.gitFeatures.getBisectLogPath(msg.repo);
				let error: ErrorInfo = file === null ? t('No bisect is in progress.') : null;
				if (file !== null) {
					try {
						await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: true, viewColumn: getConfig().openNewTabEditorGroup });
					} catch (err) {
						error = String(err);
					}
				}
				this.sendMessage({ command: 'viewBisectLog', error: error });
				break;
			}
			case 'savePatch':
				this.sendMessage({ command: 'savePatch', error: await this.savePatch(msg.repo, msg.kind, msg.hashes, msg.name, msg.copy) });
				break;
			case 'checkPatch': {
				const uris = await vscode.window.showOpenDialog({ defaultUri: vscode.Uri.file(msg.repo), canSelectFiles: true, canSelectFolders: false, canSelectMany: false, openLabel: t('Apply Patch'), filters: { [t('Patches')]: ['patch', 'diff'], [t('All Files')]: ['*'] } });
				if (typeof uris === 'undefined' || uris.length === 0) {
					this.sendMessage({ command: 'checkPatch', patch: null, error: null });
				} else {
					const result = await this.gitFeatures.checkPatch(msg.repo, uris[0].fsPath);
					this.sendMessage({ command: 'checkPatch', patch: result.patch, error: result.error });
				}
				break;
			}
			case 'applyPatch':
				this.sendMessage({
					command: 'applyPatch',
					error: msg.asCommits
						? await this.undoManager.trackHead(msg.repo, t('Apply Patch'), () => this.gitFeatures.applyPatch(msg.repo, msg.file, true), (error) => error === null)
						: await this.gitFeatures.applyPatch(msg.repo, msg.file, false)
				});
				break;
			case 'loadStashableFiles': {
				const result = await this.gitFeatures.getStashableFiles(msg.repo);
				this.sendMessage({ command: 'loadStashableFiles', files: result.files, filePath: msg.filePath, stagedSupported: this.dataSource.isStashStagedSupported(), error: result.error });
				break;
			}
			case 'restoreFileFromStash': {
				const result = await this.gitFeatures.restoreFileFromStash(msg.repo, msg.stashHash, msg.filePath, msg.untracked, msg.force);
				this.sendMessage({ command: 'restoreFileFromStash', stashHash: msg.stashHash, selector: msg.selector, filePath: msg.filePath, untracked: msg.untracked, hasChanges: result.hasChanges, error: result.error });
				break;
			}
			case 'viewVisualFileHistory':
				vscode.commands.executeCommand('gitnext.visualFileHistory', { repo: msg.repo, filePath: msg.filePath, commitHash: msg.commitHash }).then(() => { }, () => { });
				break;
			case 'viewFileTimeMachine':
				vscode.commands.executeCommand('gitnext.fileTimeMachine', { repo: msg.repo, filePath: msg.filePath, commitHash: msg.commitHash }).then(() => { }, () => { });
				break;
			case 'loadLanguageModels':
				await this.sendLanguageModels();
				break;
			case 'loadAiConfig':
				await this.sendAiConfig();
				break;
			case 'fetchAiModels': {
				const discovered = await fetchProviderModels();
				this.sendMessage({ command: 'fetchAiModels', models: discovered.models, error: discovered.error });
				break;
			}
			case 'setAiApiKey':
				// Ask for the API key (from the Explain tab or Settings), then refresh AI config & models
				await vscode.commands.executeCommand('gitnext.ai.setApiKey');
				await this.sendAiState();
				break;
			case 'clearAiApiKey':
				await vscode.commands.executeCommand('gitnext.ai.clearApiKey');
				await this.sendAiState();
				break;
			case 'cancelExplainCommit':
				this.cancelExplain();
				break;
			case 'explainCommit':
				this.explainCommit(msg.repo, msg.commitHash, msg.modelId, msg.endpoint).catch((error) => {
					const reason = error instanceof Error ? error.message : String(error);
					this.logger.logError('Unable to explain commit "' + msg.commitHash + '": ' + reason);
				});
				break;
			case 'cancelGenerateCommitMessage':
				this.cancelGenerateCommitMessage();
				break;
			case 'generateCommitMessage':
				this.generateCommitMessageForView(msg.repo, msg.modelId, msg.endpoint).catch((error) => {
					const reason = error instanceof Error ? error.message : String(error);
					this.logger.logError('Unable to generate commit message: ' + reason);
				});
				break;
			case 'useGeneratedCommitMessage': {
				const trimmed = msg.message.trim();
				if (trimmed === '') {
					this.sendMessage({ command: 'useGeneratedCommitMessage', copiedToClipboard: false, error: t('The message can\'t be empty.') });
					break;
				}
				const scmResult = await fillScmCommitMessage(msg.repo, trimmed, true);
				if (scmResult.filled) {
					this.sendMessage({ command: 'useGeneratedCommitMessage', copiedToClipboard: false, error: scmResult.error });
				} else {
					const copyError = await copyToClipboard(trimmed);
					if (copyError === null) vscode.window.setStatusBarMessage(t('Copied the generated commit message to the clipboard.'), 4000);
					this.sendMessage({ command: 'useGeneratedCommitMessage', copiedToClipboard: copyError === null, error: copyError });
				}
				break;
			}
			case 'loadWorkingTreeStatus':
			case 'stageFiles':
			case 'unstageFiles':
			case 'discardWorkingChanges':
			case 'loadFileHunkDiff':
			case 'applyHunkPatch':
			case 'commitStagedChanges':
			case 'moveBranch':
			case 'loadPullRequestBadges':
			case 'loadPullRequestDetails':
			case 'loadCommitExtras':
			case 'setCommitNote':
			case 'runWorkflowMacro':
			case 'exportGraphSvg':
			case 'loadBranchCommits':
			case 'loadRepoMetadata':
			case 'togglePinBranch':
			case 'saveFilterPreset':
			case 'deleteFilterPreset':
			case 'loadWorktreeWip':
			case 'loadReviewSession':
			case 'updateReviewSession':
			case 'aiSearchCommits':
			case 'generateStashMessage':
			case 'restoreFilesFromCommit':
			case 'exportAgentContext':
			case 'openHookFile':
			case 'pushToCommit':
			case 'batchSquashCommits':
			case 'batchDropCommits':
			case 'aiChangelogFromCommits':
			case 'addToGitignore':
			case 'loadContributors':
			case 'startWorkBranch':
			case 'loadCodingAgents':
			case 'toggleCodingAgentMcp':
			case 'toggleCodingAgentHooks':
			case 'copyWipToWorktree':
			case 'saveExtendedSettings':
			case 'loadHostingIntegrations':
			case 'runSettingsCommand':
			case 'openSettingsSearch':
			case 'openCompanionFeature':
				await handleCompanionMessage(msg, {
					dataSource: this.dataSource,
					gitFeatures: this.gitFeatures,
					undoManager: this.undoManager,
					signCommits: signCommits,
					extensionPath: this.extensionPath,
					metadataStore: this.extensionState.metadataStore,
					sendMessage: (response) => this.sendMessage(response)
				});
				break;
		}
	}

	/**
	 * Change the message of a commit of the current branch: the commit HEAD refers to is amended, an older commit is reworded by an
	 * interactive rebase from its parent (the commits between it and HEAD can't be merges).
	 */
	private async editCommitMessage(
		repo: string,
		hash: string,
		message: string,
		sign: boolean,
		amendOptions?: { includeStaged: boolean, stageAll: boolean, resetAuthorDate: boolean, noVerify: boolean }
	): Promise<ErrorInfo> {
		const head = await this.gitFeatures.resolveCommit(repo, 'HEAD');
		if (head === hash) {
			return this.gitFeatures.amendCommit(repo, message, {
				includeStaged: !!(amendOptions && amendOptions.includeStaged),
				stageAll: !!(amendOptions && amendOptions.stageAll),
				resetAuthorDate: !!(amendOptions && amendOptions.resetAuthorDate),
				sign: sign,
				noVerify: !!(amendOptions && amendOptions.noVerify)
			});
		}
		if (message.trim() === '') return t('The message can\'t be empty.');
		const parent = await this.gitFeatures.resolveCommit(repo, hash + '^');
		if (parent === null) return t('The message of the first commit can only be changed while it\'s the latest commit.');
		const { commits, error } = await this.dataSource.getRebaseCommits(repo, parent);
		if (error !== null) return error;
		if (commits.length === 0 || commits[0].hash !== hash) return t('Only the commits of the current branch (since its latest merge) can be changed.');
		return this.dataSource.rebaseInteractive(repo, parent, commits.map((commit) => ({ action: commit.hash === hash ? 'reword' : 'pick', hash: commit.hash, message: commit.hash === hash ? message : null })));
	}

	/**
	 * Save a patch to a file (chosen by the person), or copy it to the clipboard.
	 */
	private async savePatch(repo: string, kind: 'commits' | 'stash' | 'uncommitted', hashes: ReadonlyArray<string>, name: string, copy: boolean): Promise<ErrorInfo> {
		let targetPath: string | null = null;
		if (!copy) {
			const uri = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(repo, name.replace(/[\\/:*?"<>|]/g, '-'))), saveLabel: t('Save Patch'), filters: { [t('Patches')]: ['patch'] } });
			if (typeof uri === 'undefined') return null;
			targetPath = uri.fsPath;
		}
		const result = kind === 'commits' ? await this.gitFeatures.getCommitsPatch(repo, hashes)
			: kind === 'stash' ? await this.gitFeatures.getStashPatch(repo, hashes[0])
				: await this.gitFeatures.getUncommittedPatch(repo);
		if (result.error !== null) return result.error;
		if (result.patch === '') return t('There are no changes to save as a patch.');
		if (copy || targetPath === null) {
			const error = await copyToClipboard(result.patch);
			if (error === null) vscode.window.setStatusBarMessage(t('Copied the patch to the clipboard.'), 4000);
			return error;
		}
		try {
			await fs.promises.writeFile(targetPath, result.patch);
		} catch (error) {
			return t('Unable to save the patch: {0}', String(error));
		}
		vscode.window.setStatusBarMessage(t('Saved the patch to {0}.', targetPath), 4000);
		return null;
	}

	/**
	 * Open the changes of files between two commits in one editor (the multi-file diff editor of Visual Studio Code).
	 */
	private async openAllChanges(repo: string, title: string, fromHash: string, toHash: string, fileChanges: ReadonlyArray<{ oldFilePath: string, newFilePath: string, type: GitFileStatus }>): Promise<ErrorInfo> {
		await syncDiffHideUnchanged();
		const resources = fileChanges.map((file) => [
			vscode.Uri.file(path.join(repo, file.newFilePath)),
			encodeDiffDocUri(repo, file.oldFilePath, fromHash, file.type, DiffSide.Old),
			encodeDiffDocUri(repo, file.newFilePath, toHash, file.type, DiffSide.New)
		]);
		try {
			await vscode.commands.executeCommand('vscode.changes', title, resources);
			return null;
		} catch (_) {
			return t('This version of Visual Studio Code can\'t show the changes of several files together. Click on each file to see its changes.');
		}
	}

	/**
	 * Notify any active GitNext View that the Commit Details View action bar or diff mode changed.
	 */
	public static notifyCdvConfigChanged() {
		const panel = GitGraphView.currentPanel;
		if (typeof panel === 'undefined') return;
		if (panel.panel.visible && panel.isGraphViewLoaded) {
			panel.sendCdvConfig();
		} else {
			panel.panelSync.markCdvDirty();
		}
	}

	/**
	 * Send updated Commit Details View action bar & diff settings to the front-end.
	 */
	private sendCdvConfig() {
		const cfg = getConfig();
		const cdv = cfg.commitDetailsView;
		this.sendMessage({ command: 'updateCdvConfig', actions: cdv.actions, fileTreeCompactFolders: cdv.fileTreeCompactFolders, fileTreeDefaultExpanded: cdv.fileTreeDefaultExpanded, fileViewType: cdv.fileViewType, hideUnchangedRegions: cdv.hideUnchangedRegions, pullRequestStatusEnabled: cfg.pullRequestStatusEnabled, rowActions: cfg.rowActions, statGuides: cdv.statGuides });
	}

	/**
	 * Send the current AI settings (including whether an API key is stored) to the front-end.
	 */
	private async sendAiConfig() {
		const ai = await loadAiSettingsSnapshot();
		this.sendMessage({ command: 'updateAiConfig', ai: ai });
	}

	/**
	 * Refresh both AI settings and available language models in the front-end.
	 */
	private async sendAiState() {
		await Promise.all([this.sendAiConfig(), this.sendLanguageModels()]);
	}

	public get panelVisible(): boolean {
		return this.isPanelVisible;
	}

	public sendRefreshIfRepo(repo: string) {
		if (this.currentRepo === repo && this.isPanelVisible) {
			this.sendMessage({ command: 'refresh' });
		}
	}

	public focusRepoWorktree(repo: string, worktreePath?: string) {
		this.respondLoadRepos(this.repoManager.getRepos(), { repo: repo, worktreePath: worktreePath });
	}

	/**
	 * Send the available language models (and whether an API key is missing) to the front-end.
	 */
	private async sendLanguageModels() {
		const result = await getLanguageModels('explainAndSearch');
		this.sendMessage({ command: 'loadLanguageModels', models: result.models, needsApiKey: result.needsApiKey, error: result.error });
	}

	/**
	 * Cancel an in-progress commit explanation, if any.
	 */
	private cancelExplain() {
		if (this.explainCancellation !== null) {
			this.explainCancellation.cancel();
			this.explainCancellation.dispose();
			this.explainCancellation = null;
		}
	}

	/**
	 * Cancel an in-progress commit message generation, if any.
	 */
	private cancelGenerateCommitMessage() {
		if (this.commitMessageCancellation !== null) {
			this.commitMessageCancellation.cancel();
			this.commitMessageCancellation.dispose();
			this.commitMessageCancellation = null;
		}
	}

	/**
	 * Explain a commit with a language model, sending the explanation to the front-end as it's received.
	 */
	private async explainCommit(repo: string, hash: string, modelId: string | null, expectedEndpoint?: string | null) {
		this.cancelExplain();
		const cancellation = this.explainCancellation = new vscode.CancellationTokenSource();
		const send = (text: string, done: boolean, model: string | null, truncated: boolean, error: ErrorInfo, cancelled?: boolean) => this.sendMessage({ command: 'explainCommit', commitHash: hash, text: text, done: done, model: model, truncated: truncated, error: error, cancelled: cancelled });
		try {
			if (!getConfig().explainCommit) {
				send('', true, null, false, t('Explaining commits is turned off (the "gitnext.ai.explainCommit.enabled" setting).'));
				return;
			}
			if (typeof expectedEndpoint !== 'undefined') {
				const direct = getDirectAiConfigForTask('explainAndSearch').direct;
				const actualEndpoint = direct !== null ? getHost(direct.baseUrl) : null;
				if (expectedEndpoint !== actualEndpoint) {
					void this.sendLanguageModels();
					send('', true, null, false, t('The AI provider or API URL changed. Review the updated destination and try again.'));
					return;
				}
			}
			const commit = await this.gitFeatures.getCommitForExplanation(repo, hash);
			if (cancellation.token.isCancellationRequested) {
				send('', true, null, false, null, true);
				return;
			}
			if (commit.error !== null) {
				send('', true, null, false, commit.error);
				return;
			}
			let lastSent = 0;
			const result = await explainCommit(commit.text, modelId, getLanguage(), (text, model) => {
				if (cancellation.token.isCancellationRequested || Date.now() - lastSent < 150) return;
				lastSent = Date.now();
				send(text, false, model, commit.truncated, null);
			}, cancellation.token);
			const cancelled = cancellation.token.isCancellationRequested;
			// Also sent when it was cancelled (by stopping or explaining another commit), so that it doesn't look like it's still being explained
			send(result.text, true, result.model, commit.truncated, cancelled ? null : result.error, cancelled);
		} finally {
			cancellation.dispose();
			if (this.explainCancellation === cancellation) this.explainCancellation = null;
		}
	}

	/**
	 * Generate a commit message for a repository's uncommitted changes, streaming updates to the front-end.
	 */
	private async generateCommitMessageForView(repo: string, modelId: string | null, expectedEndpoint?: string | null) {
		this.cancelGenerateCommitMessage();
		const cancellation = this.commitMessageCancellation = new vscode.CancellationTokenSource();
		const send = (text: string, done: boolean, model: string | null, scope: 'staged' | 'unstaged' | 'none', truncated: boolean, error: ErrorInfo, cancelled?: boolean) => this.sendMessage({ command: 'generateCommitMessage', text: text, done: done, model: model, scope: scope, truncated: truncated, error: error, cancelled: cancelled });
		try {
			if (!getConfig().aiCommitMessage) {
				send('', true, null, 'none', false, t('Generating commit messages with AI is turned off (the "gitnext.ai.commitMessage.enabled" setting).'));
				return;
			}
			if (typeof expectedEndpoint !== 'undefined') {
				const direct = getDirectAiConfigForTask('commitMessage').direct;
				const actualEndpoint = direct !== null ? getHost(direct.baseUrl) : null;
				if (expectedEndpoint !== actualEndpoint) {
					void this.sendAiState();
					send('', true, null, 'none', false, t('The AI provider or API URL changed. Review the updated destination and try again.'));
					return;
				}
			}
			const changes = await this.gitFeatures.getChangesForCommitMessage(repo);
			if (cancellation.token.isCancellationRequested) {
				send('', true, null, 'none', false, null, true);
				return;
			}
			if (changes.error !== null) {
				send('', true, null, 'none', false, changes.error);
				return;
			}
			if (changes.scope === 'none' || changes.text.trim() === '') {
				send('', true, null, 'none', false, t('There are no uncommitted changes to generate a commit message for.'));
				return;
			}
			let lastSent = 0;
			const result = await generateCommitMessage(changes.text, changes.recentSubjects, '', modelId, getLanguage(), (text, model) => {
				if (cancellation.token.isCancellationRequested || Date.now() - lastSent < 120) return;
				lastSent = Date.now();
				send(text, false, model, changes.scope, changes.truncated, null);
			}, cancellation.token);
			const cancelled = cancellation.token.isCancellationRequested;
			send(result.text, true, result.model, changes.scope, changes.truncated, cancelled ? null : result.error, cancelled);
		} finally {
			cancellation.dispose();
			if (this.commitMessageCancellation === cancellation) this.commitMessageCancellation = null;
		}
	}

	/**
	 * Send a message to the front-end.
	 * @param msg The message to be sent.
	 */
	private sendMessage(msg: ResponseMessage) {
		if (this.isDisposed()) {
			this.logger.log('The GitNext View has already been disposed, ignored sending "' + msg.command + '" message.');
		} else {
			this.panel.webview.postMessage(msg).then(
				() => { },
				() => {
					if (this.isDisposed()) {
						this.logger.log('The GitNext View was disposed while sending "' + msg.command + '" message.');
					} else {
						this.logger.logError('Unable to send "' + msg.command + '" message to the GitNext View.');
					}
				}
			);
		}
	}

	/**
	 * Update the HTML document loaded in the Webview.
	 */
	private update() {
		this.panel.webview.html = this.getHtmlForWebview();
	}

	/**
	 * Get the HTML document to be loaded in the Webview.
	 * @returns The HTML.
	 */
	private getHtmlForWebview() {
		const config = getConfig(), nonce = getNonce();
		const initialState: GitGraphViewInitialState = {
			config: {
				ai: config.ai,
				appearance: config.appearance,
				autolinks: config.autolinks,
				commitDetailsView: config.commitDetailsView,
				commitOrdering: config.commitOrder,
				contextMenuActionsVisibility: config.contextMenuActionsVisibility,
				customBranchGlobPatterns: config.customBranchGlobPatterns,
				customEmojiShortcodeMappings: config.customEmojiShortcodeMappings,
				customPullRequestProviders: config.customPullRequestProviders,
				customRemotes: config.customRemotes,
				dateFormat: config.dateFormat,
				defaultAgent: config.defaultCodingAgent,
				defaultColumnVisibility: config.defaultColumnVisibility,
				dialogDefaults: config.dialogDefaults,
				editorAnnotations: config.editorAnnotationsSnapshot,
				settingValues: config.allSettingValues,
				iconColorStyle: config.iconColorStyle,
				enhancedAccessibility: config.enhancedAccessibility,
				explainCommit: config.explainCommit,
				fetchAndPrune: config.fetchAndPrune,
				fetchAndPruneTags: config.fetchAndPruneTags,
				fetchAvatars: config.fetchAvatars && this.extensionState.isAvatarStorageAvailable(),
				graph: config.graph,
				includeCommitsMentionedByReflogs: config.includeCommitsMentionedByReflogs,
				initialLoadCommits: config.initialLoadCommits,
				keybindings: config.keybindings,
				launchpad: config.launchpadConfig,
				loadMoreCommits: config.loadMoreCommits,
				loadMoreCommitsAutomatically: config.loadMoreCommitsAutomatically,
				markdown: config.markdown,
				mute: config.muteCommits,
				onlyFollowFirstParent: config.onlyFollowFirstParent,
				onRepoLoad: config.onRepoLoad,
				pullRequestStatusEnabled: config.pullRequestStatusEnabled,
				rowActions: config.rowActions,
				scmViews: config.scmViewsConfig,
				startWorkBranchFormat: config.startWorkBranchFormat,
				terminalLinks: config.terminalLinks,
				workflowMacros: config.workflowMacros,
				referenceLabels: config.referenceLabels,
				repoDropdownOrder: config.repoDropdownOrder,
				showRemoteBranches: config.showRemoteBranches,
				showStashes: config.showStashes,
				showTags: config.showTags
			},
			l10n: getL10nBundle(),
			lastActiveRepo: this.extensionState.getLastActiveRepo(),
			loadViewTo: this.loadViewTo,
			repos: this.repoManager.getRepos(),
			loadRepoInfoRefreshId: this.loadRepoInfoRefreshId,
			loadCommitsRefreshId: this.loadCommitsRefreshId
		};
		const globalState = this.extensionState.getGlobalViewState();
		const workspaceState = this.extensionState.getWorkspaceViewState();

		let body, numRepos = Object.keys(initialState.repos).length, colorVars = '', colorParams = '';
		for (let i = 0; i < initialState.config.graph.colours.length; i++) {
			colorVars += '--git-graph-color' + i + ':' + initialState.config.graph.colours[i] + '; ';
			colorParams += '[data-color="' + i + '"]{--git-graph-color:var(--git-graph-color' + i + ');} ';
		}

		if (this.dataSource.isGitExecutableUnknown()) {
			body = `<body class="unableToLoad">
			<h2>${t('Unable to load GitNext')}</h2>
			<p class="unableToLoadMessage">${t(UNABLE_TO_FIND_GIT_MSG)}</p>
			</body>`;
		} else if (numRepos > 0) {
			body = `<body>
			<div id="view" tabindex="-1">
				<div id="controls">
					<span id="repoControl"><div id="repoDropdown" class="dropdown" data-label="${t('Repo')}" data-icon="repo"></div></span>
					<span id="branchControl"><div id="branchDropdown" class="dropdown" data-label="${t('Branches')}" data-icon="branches"></div></span>
					<span id="authorControl"><div id="authorDropdown" class="dropdown" data-label="${t('Authors')}" data-icon="person"></div></span>
					<div id="stashBtn" class="controlPill hidden"></div>
					<div id="worktreeBtn" class="controlPill hidden"></div>
					<label id="showRemoteBranchesControl"><input type="checkbox" id="showRemoteBranchesCheckbox" tabindex="-1"><span class="customCheckbox"></span>${t('Show Remote Branches')}</label>
					<div id="controlsSpacer"></div>
					<div id="scrollToHeadBtn" class="controlPill" title="${t('Scroll to HEAD')}"></div>
					<div id="syncControl" role="group"><div id="fetchBtn" class="syncBtn"></div><div id="pullBtn" class="syncBtn"></div><div id="pushBtn" class="syncBtn"></div></div>
					<div id="undoBtn" class="controlBtn hidden"></div>
					<div id="refreshBtn" class="controlBtn"></div>
					<div id="toolsMenuBtn" class="controlBtn" title="${t('Tools, Insights & AI')}"></div>
					<div id="terminalBtn" class="controlBtn" title="${t('Open a Terminal for this Repository')}"></div>
					<div id="settingsBtn" class="controlBtn" title="${t('Repository Settings')}"></div>
					<div id="graphOverviewBar"></div>
					<div id="fileHistoryBar"></div>
					<div id="compareBar"></div>
					<div id="operationBar"></div>
					<div id="minimap"></div>
				</div>
				<div id="content">
					<div id="commitGraph"></div>
					<div id="commitTable"></div>
				</div>
				<div id="footer"></div>
			</div>
			<div id="scrollShadow"></div>
			<script nonce="${nonce}">var initialState = ${serialiseForScript(initialState)}, globalState = ${serialiseForScript(globalState)}, workspaceState = ${serialiseForScript(workspaceState)};</script>
			<script nonce="${nonce}" src="${this.getMediaUri('out.min.js')}"></script>
			</body>`;
		} else {
			body = `<body class="unableToLoad">
			<h2>${t('Unable to load GitNext')}</h2>
			<p class="unableToLoadMessage">${t('No Git repositories were found in the current workspace when it was last scanned by GitNext.')}</p>
			<p>${t('If your repositories are in subfolders of the open workspace folder(s), make sure you have set the GitNext Setting "gitnext.maxDepthOfRepoSearch" appropriately (read the {0} for more information).', '<a href="https://github.com/aimuch/vscode-gitnext/blob/main/docs/extension-settings.md#max-depth-of-repo-search" target="_blank">' + t('documentation') + '</a>')}</p>
			<p><div id="rescanForReposBtn" class="roundedBtn">${t('Re-scan the current workspace for repositories')}</div></p>
			<script nonce="${nonce}">(function(){ var api = acquireVsCodeApi(); document.getElementById('rescanForReposBtn').addEventListener('click', function(){ api.postMessage({command: 'rescanForRepos'}); }); })();</script>
			</body>`;
		}
		this.panelSync.markGraphRendered(numRepos > 0 && !this.dataSource.isGitExecutableUnknown(), this.panel.visible);
		this.loadViewTo = null;

		return `<!DOCTYPE html>
		<html lang="${getLanguage() === 'zh-cn' ? 'zh-CN' : 'en'}">
			<head>
				<meta charset="UTF-8">
				<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${standardiseCspSource(this.panel.webview.cspSource)} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src data: ${standardiseCspSource(this.panel.webview.cspSource)}; font-src ${standardiseCspSource(this.panel.webview.cspSource)};">
				<meta name="viewport" content="width=device-width, initial-scale=1.0">
				<link rel="stylesheet" type="text/css" href="${this.getMediaUri('out.min.css')}">
				<title>GitNext</title>
				<style>body{${colorVars}} ${colorParams}</style>
			</head>
			${body}
		</html>`;
	}


	/* URI Manipulation Methods */

	/**
	 * Get the directories that the Webview can load resources from: the extension's media, and the extensions that contribute file icon themes.
	 * @param extensionPath The absolute file path of the directory containing the extension.
	 * @returns The directories.
	 */
	private getLocalResourceRoots(extensionPath: string) {
		return [vscode.Uri.file(path.join(extensionPath, 'media'))].concat(getFileIconThemeExtensionPaths().map((extensionPath) => vscode.Uri.file(extensionPath)));
	}

	/**
	 * Send the file icon theme used by Visual Studio Code to the Webview. If its definition can't be read (e.g. while the extension that
	 * generates it is writing it, as vscode-icons does), it's sent again once it can be. It's also sent again when its definition changes.
	 */
	private sendFileIconTheme() {
		if (this.fileIconThemeRetry !== null) {
			clearTimeout(this.fileIconThemeRetry);
			this.fileIconThemeRetry = null;
		}
		const found = findFileIconTheme(), theme = found !== null ? this.getFileIconTheme(found) : null;
		this.watchFileIconTheme(found !== null ? found.path : null);
		if (found !== null && theme === null) {
			const retry = this.fileIconThemeRetries < MAX_FILE_ICON_THEME_RETRIES;
			this.logger.logError('Unable to read the file icon theme "' + found.id + '" (' + found.path + ')' + (retry ? ', it will be read again' : ''));
			if (retry) {
				this.fileIconThemeRetries++;
				this.fileIconThemeRetry = setTimeout(() => {
					this.fileIconThemeRetry = null;
					this.sendFileIconTheme();
				}, FILE_ICON_THEME_RETRY_DELAY);
			}
		} else {
			this.fileIconThemeRetries = 0;
		}
		this.sendMessage({ command: 'loadFileIconTheme', theme: theme });
	}

	/**
	 * Watch the definition of the file icon theme, sending the theme to the Webview again when it changes.
	 * @param themePath The path of the definition, or NULL to stop watching.
	 */
	private watchFileIconTheme(themePath: string | null) {
		if (themePath === this.fileIconThemeWatched) return;
		if (this.fileIconThemeWatcher !== null) {
			this.fileIconThemeWatcher.dispose();
			this.fileIconThemeWatcher = null;
		}
		this.fileIconThemeWatched = themePath;
		if (themePath === null) return;
		let timeout: NodeJS.Timeout | null = null;
		const onChange = () => {
			// The definition may be written several times in quick succession
			if (timeout !== null) clearTimeout(timeout);
			timeout = setTimeout(() => {
				timeout = null;
				this.fileIconThemeRetries = 0;
				if (this.isGraphViewLoaded) this.sendFileIconTheme();
			}, FILE_ICON_THEME_CHANGE_DELAY);
		};
		const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(path.dirname(themePath)), path.basename(themePath)));
		watcher.onDidChange(onChange);
		watcher.onDidCreate(onChange);
		this.fileIconThemeWatcher = {
			dispose: () => {
				if (timeout !== null) clearTimeout(timeout);
				watcher.dispose();
			}
		};
	}

	/**
	 * Get the file icon theme used by Visual Studio Code, with the URIs of its fonts & images converted into Webview URIs.
	 * @param theme The id of the file icon theme, and the path of its definition.
	 * @returns The file icon theme, or NULL if its definition couldn't be read.
	 */
	private getFileIconTheme(theme: { id: string, path: string }) {
		const roots = this.panel.webview.options.localResourceRoots || [];
		if (!roots.some((root) => theme.path.startsWith(root.fsPath + path.sep))) {
			// The extension contributing the file icon theme was installed after the view was opened
			this.panel.webview.options = Object.assign({}, this.panel.webview.options, { localResourceRoots: this.getLocalResourceRoots(this.extensionPath) });
		}
		return buildFileIconTheme(theme.id, theme.path, (absolutePath) => this.panel.webview.asWebviewUri(vscode.Uri.file(absolutePath)).toString(), getLanguageFiles());
	}

	/**
	 * Get a WebviewUri for a media file included in the extension.
	 * @param file The file name in the `media` directory.
	 * @returns The WebviewUri.
	 */
	private getMediaUri(file: string) {
		return this.panel.webview.asWebviewUri(this.getUri('media', file));
	}

	/**
	 * Get a File Uri for a resource file included in the extension.
	 * @param file The file name in the `resource` directory.
	 * @returns The Uri.
	 */
	private getResourcesUri(file: string) {
		return this.getUri('resources', file);
	}

	/**
	 * Get a File Uri for a file included in the extension.
	 * @param pathComps The path components relative to the root directory of the extension.
	 * @returns The File Uri.
	 */
	private getUri(...pathComps: string[]) {
		return vscode.Uri.file(path.join(this.extensionPath, ...pathComps));
	}


	/* Response Construction Methods */

	/**
	 * Send the known repositories to the front-end.
	 * @param repos The set of known repositories.
	 * @param loadViewTo What to load the view to.
	 */
	private respondLoadRepos(repos: GitRepoSet, loadViewTo: LoadGitGraphViewTo) {
		this.sendMessage({
			command: 'loadRepos',
			repos: repos,
			lastActiveRepo: this.extensionState.getLastActiveRepo(),
			loadViewTo: loadViewTo
		});
	}
}

/**
 * Serialise a value as JSON that's embedded in a script element of the Webview's HTML. "<" is escaped, so that a string in the value
 * (e.g. the name of a repository or branch, or a setting) can't end the script element (e.g. with "</script>").
 * @param value The value.
 * @returns The JSON.
 */
export function serialiseForScript(value: any) {
	const json = JSON.stringify(value);
	return typeof json === 'string' ? json.replace(/</g, '\\u003c') : 'undefined';
}

/**
 * Standardise the CSP Source provided by Visual Studio Code for use with the Webview. It is idempotent unless called with http/https URI's, in which case it keeps only the authority portion of the http/https URI. This is necessary to be compatible with some web browser environments.
 * @param cspSource The value provide by Visual Studio Code.
 * @returns The standardised CSP Source.
 */
export function standardiseCspSource(cspSource: string) {
	if (cspSource.startsWith('http://') || cspSource.startsWith('https://')) {
		const pathIndex = cspSource.indexOf('/', 8), queryIndex = cspSource.indexOf('?', 8), fragmentIndex = cspSource.indexOf('#', 8);
		let endOfAuthorityIndex = pathIndex;
		if (queryIndex > -1 && (queryIndex < endOfAuthorityIndex || endOfAuthorityIndex === -1)) endOfAuthorityIndex = queryIndex;
		if (fragmentIndex > -1 && (fragmentIndex < endOfAuthorityIndex || endOfAuthorityIndex === -1)) endOfAuthorityIndex = fragmentIndex;
		return endOfAuthorityIndex > -1 ? cspSource.substring(0, endOfAuthorityIndex) : cspSource;
	} else {
		return cspSource;
	}
}
