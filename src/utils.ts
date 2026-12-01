import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { AI_PROVIDER_VALUES } from './aiProviders';
import { COMMIT_ACTION_IDS, GRAPH_COLOUR_PRESET_NAMES, ROW_ACTIONS_POSITIONS, getConfig, getSettingFallback, saveSettingFallback } from './config';
import { DataSource } from './dataSource';
import { DiffSide, encodeDiffDocUri } from './diffDocProvider';
import { ExtensionState } from './extensionState';
import { ErrorInfo, GitFileStatus, GitLineRange, GitRepoSet, PullRequestConfig, PullRequestProvider, RepoDropdownOrder } from './types';
import { getLanguage, t } from './l10n';

export const UNCOMMITTED = '*';
export const UNABLE_TO_FIND_GIT_MSG = 'Unable to find a Git executable. Either: Set the Visual Studio Code Setting "git.path" to the path and filename of an existing Git executable, or install Git and restart Visual Studio Code.';


/* Path Manipulation */

const FS_REGEX = /\\/g;

/**
 * Get the normalised path of a URI.
 * @param uri The URI.
 * @returns The normalised path.
 */
export function getPathFromUri(uri: vscode.Uri) {
	return uri.fsPath.replace(FS_REGEX, '/');
}

/**
 * Get the normalised path of a string.
 * @param str The string.
 * @returns The normalised path.
 */
export function getPathFromStr(str: string) {
	return str.replace(FS_REGEX, '/');
}

/**
 * Get the path with a trailing slash.
 * @param path The path.
 * @returns The path with a trailing slash.
 */
export function pathWithTrailingSlash(path: string) {
	return path.endsWith('/') ? path : path + '/';
}

/**
 * Check whether a path is within the current Visual Studio Code Workspace.
 * @param path The path to check.
 * @returns TRUE => Path is in workspace, FALSE => Path isn't in workspace.
 */
export function isPathInWorkspace(path: string) {
	let rootsExact = [], rootsFolder = [], workspaceFolders = vscode.workspace.workspaceFolders;
	if (typeof workspaceFolders !== 'undefined') {
		for (let i = 0; i < workspaceFolders.length; i++) {
			let tmpPath = getPathFromUri(workspaceFolders[i].uri);
			rootsExact.push(tmpPath);
			rootsFolder.push(pathWithTrailingSlash(tmpPath));
		}
	}
	return rootsExact.indexOf(path) > -1 || rootsFolder.findIndex(x => path.startsWith(x)) > -1;
}

/**
 * Get the normalised canonical absolute path (i.e. resolves symlinks in `path`).
 * @param path The path.
 * @param native Use the native realpath.
 * @returns The normalised canonical absolute path.
 */
export function realpath(path: string, native: boolean = false) {
	return new Promise<string>((resolve) => {
		(native ? fs.realpath.native : fs.realpath)(path, (err, resolvedPath) => resolve(err !== null ? path : getPathFromUri(vscode.Uri.file(resolvedPath))));
	});
}

/**
 * Transform the path from a canonical absolute path to use symbolic links if the containing Visual Studio Code workspace folder has symbolic link(s).
 * @param path The canonical absolute path.
 * @returns The transformed path.
 */
export async function resolveToSymbolicPath(path: string) {
	let workspaceFolders = vscode.workspace.workspaceFolders;
	if (typeof workspaceFolders !== 'undefined') {
		for (let i = 0; i < workspaceFolders.length; i++) {
			let rootSymPath = getPathFromUri(workspaceFolders[i].uri);
			let rootCanonicalPath = await realpath(rootSymPath);
			if (path === rootCanonicalPath) {
				return rootSymPath;
			} else if (path.startsWith(rootCanonicalPath + '/')) {
				return rootSymPath + path.substring(rootCanonicalPath.length);
			} else if (rootCanonicalPath.startsWith(path + '/')) {
				let symPath = rootSymPath;
				let first = symPath.indexOf('/');
				while (true) {
					if (path === symPath || path === await realpath(symPath)) return symPath;
					let next = symPath.lastIndexOf('/');
					if (first !== next && next > -1) {
						symPath = symPath.substring(0, next);
					} else {
						return path;
					}
				}
			}
		}
	}
	return path;
}

/**
 * Checks whether a file exists, and the user has access to read it.
 * @param path The path of the file.
 * @returns Promise resolving to a boolean: TRUE => File exists, FALSE => File doesn't exist.
 */
export function doesFileExist(path: string) {
	return new Promise<boolean>((resolve) => {
		fs.access(path, fs.constants.R_OK, (err) => resolve(err === null));
	});
}


/* General Methods */

/**
 * Abbreviate a commit hash to the first eight characters.
 * @param commitHash The full commit hash.
 * @returns The abbreviated commit hash.
 */
export function abbrevCommit(commitHash: string) {
	return commitHash.substring(0, 8);
}

/**
 * Abbreviate a string to the specified number of characters.
 * @param text The string to abbreviate.
 * @param toChars The number of characters to abbreviate the string to.
 * @returns The abbreviated string.
 */
export function abbrevText(text: string, toChars: number) {
	return text.length <= toChars ? text : text.substring(0, toChars - 1) + '...';
}

/**
 * Get the relative time difference between the current time and a Unix timestamp.
 * @param unixTimestamp The Unix timestamp.
 * @returns The relative time difference (e.g. 12 minutes ago).
 */
export function getRelativeTimeDiff(unixTimestamp: number) {
	let diff = Math.round((new Date()).getTime() / 1000) - unixTimestamp, unit;
	if (diff < 60) {
		unit = 'second';
	} else if (diff < 3600) {
		unit = 'minute';
		diff /= 60;
	} else if (diff < 86400) {
		unit = 'hour';
		diff /= 3600;
	} else if (diff < 604800) {
		unit = 'day';
		diff /= 86400;
	} else if (diff < 2629800) {
		unit = 'week';
		diff /= 604800;
	} else if (diff < 31557600) {
		unit = 'month';
		diff /= 2629800;
	} else {
		unit = 'year';
		diff /= 31557600;
	}
	diff = Math.round(diff);
	return t('{0} ' + unit + (diff !== 1 ? 's' : '') + ' ago', diff); // e.g. "{0} days ago"
}

/**
 * Gets the version of GitNext.
 * @param extensionContext The extension context of GitNext.
 * @returns The GitNext version.
 */
export function getExtensionVersion(extensionContext: vscode.ExtensionContext) {
	return new Promise<string>((resolve, reject) => {
		fs.readFile(path.join(extensionContext.extensionPath, 'package.json'), (err, data) => {
			if (err) {
				reject();
			} else {
				try {
					resolve(JSON.parse(data.toString()).version);
				} catch (_) {
					reject();
				}
			}
		});
	});
}

/**
 * Randomly generate a nonce.
 * @returns The nonce.
 */
export function getNonce() {
	let text = '';
	const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
	const bytes = crypto.randomBytes(32); // The nonce is used by the Content Security Policy of Webviews, so it must not be predictable
	for (let i = 0; i < 32; i++) {
		text += possible.charAt(bytes[i] % possible.length);
	}
	return text;
}

/**
 * Get a short name for a repository.
 * @param path The path of the repository.
 * @returns The short name.
 */
/**
 * Get a number with its English ordinal suffix (1st, 2nd, 3rd, 4th, 11th…).
 */
function getOrdinal(n: number) {
	const tens = n % 100, ones = n % 10;
	return n + (tens >= 11 && tens <= 13 ? 'th' : ones === 1 ? 'st' : ones === 2 ? 'nd' : ones === 3 ? 'rd' : 'th');
}

/**
 * Format a date with a pattern of Moment.js-style tokens: `YYYY` `YY` `MMMM` `MMM` `MM` `M` `DD` `Do` `D` `dddd` `ddd` `HH` `H` `hh` `h`
 * `mm` `ss` `A` `a`. Text in square brackets is kept as it is (e.g. `[at] HH:mm`).
 * @param unixTimestamp The date (in seconds).
 * @param pattern The pattern (empty => the short date of the locale).
 * @param localeSetting The locale (`gitnext.defaultDateLocale`: empty => the language GitNext is displayed in, "system" => the system's).
 * @returns The formatted date.
 */
export function formatDatePattern(unixTimestamp: number, pattern: string, localeSetting: string = '') {
	const date = new Date(unixTimestamp * 1000);
	const locale = localeSetting === 'system' ? undefined : localeSetting !== '' ? localeSetting : getLanguage() === 'zh-cn' ? 'zh-CN' : 'en';
	if (pattern.trim() === '') return date.toLocaleDateString(locale);
	const pad = (n: number) => (n < 10 ? '0' : '') + n, hours = date.getHours(), h12 = hours % 12 === 0 ? 12 : hours % 12;
	const tokens: { [token: string]: () => string } = {
		YYYY: () => String(date.getFullYear()),
		YY: () => String(date.getFullYear()).slice(-2),
		MMMM: () => date.toLocaleString(locale, { month: 'long' }),
		MMM: () => date.toLocaleString(locale, { month: 'short' }),
		MM: () => pad(date.getMonth() + 1),
		M: () => String(date.getMonth() + 1),
		DD: () => pad(date.getDate()),
		Do: () => getOrdinal(date.getDate()),
		D: () => String(date.getDate()),
		dddd: () => date.toLocaleString(locale, { weekday: 'long' }),
		ddd: () => date.toLocaleString(locale, { weekday: 'short' }),
		HH: () => pad(hours),
		H: () => String(hours),
		hh: () => pad(h12),
		h: () => String(h12),
		mm: () => pad(date.getMinutes()),
		ss: () => pad(date.getSeconds()),
		A: () => hours < 12 ? 'AM' : 'PM',
		a: () => hours < 12 ? 'am' : 'pm'
	};
	return pattern.replace(/\[([^\]]*)\]|YYYY|YY|MMMM|MMM|MM|M|DD|Do|D|dddd|ddd|HH|H|hh|h|mm|ss|A|a/g, (match: string, literal: string | undefined) => typeof literal === 'string' ? literal : tokens[match]());
}

export function getRepoName(path: string) {
	const firstSep = path.indexOf('/');
	if (firstSep === path.length - 1 || firstSep === -1) {
		return path; // Path has no slashes, or a single trailing slash ==> use the path
	} else {
		const p = path.endsWith('/') ? path.substring(0, path.length - 1) : path; // Remove trailing slash if it exists
		return p.substring(p.lastIndexOf('/') + 1);
	}
}

/**
 * Get a sorted list of repository paths from a given GitRepoSet.
 * @param repos The set of repositories.
 * @param order The order to sort the repositories.
 * @returns An array of ordered repository paths.
 */
export function getSortedRepositoryPaths(repos: GitRepoSet, order: RepoDropdownOrder): ReadonlyArray<string> {
	const repoPaths = Object.keys(repos);
	if (order === RepoDropdownOrder.WorkspaceFullPath) {
		return repoPaths.sort((a, b) => repos[a].workspaceFolderIndex === repos[b].workspaceFolderIndex
			? a.localeCompare(b)
			: repos[a].workspaceFolderIndex === null
				? 1
				: repos[b].workspaceFolderIndex === null
					? -1
					: repos[a].workspaceFolderIndex! - repos[b].workspaceFolderIndex!
		);
	} else if (order === RepoDropdownOrder.FullPath) {
		return repoPaths.sort((a, b) => a.localeCompare(b));
	} else {
		return repoPaths.map((path) => ({ name: repos[path].name || getRepoName(path), path: path }))
			.sort((a, b) => a.name !== b.name ? a.name.localeCompare(b.name) : a.path.localeCompare(b.path))
			.map((x) => x.path);
	}
}


/* Visual Studio Code Command Wrappers */

/**
 * Create an archive of a repository at a specific reference, and save to disk.
 * @param repo The path of the repository.
 * @param ref The reference of the revision to archive.
 * @param dataSource The DataSource instance that can be used to create the archive.
 * @returns A promise resolving to the ErrorInfo of the executed command.
 */
export function archive(repo: string, ref: string, dataSource: DataSource): Thenable<ErrorInfo> {
	return vscode.window.showSaveDialog({
		defaultUri: vscode.Uri.file(repo),
		saveLabel: t('Create Archive'),
		filters: { [t('TAR Archive')]: ['tar'], [t('ZIP Archive')]: ['zip'] }
	}).then(
		(uri) => {
			if (uri) {
				const extension = uri.fsPath.substring(uri.fsPath.lastIndexOf('.') + 1).toLowerCase();
				if (extension === 'tar' || extension === 'zip') {
					return dataSource.archive(repo, ref, uri.fsPath, extension);
				} else {
					return t('Invalid file extension "*.{0}". The archive file must have a *.tar or *.zip extension.', extension);
				}
			} else {
				return t('No file name was provided for the archive.');
			}
		},
		() => t('Visual Studio Code was unable to display the save dialog.')
	);
}


/**
 * Copy the path of a file in a repository to the clipboard.
 * @param repo The repository the file is contained in.
 * @param filePath The relative path of the file within the repository.
 * @param absolute TRUE => Absolute path, FALSE => Relative path.
 * @returns A promise resolving to the ErrorInfo of the executed command.
 */
export function copyFilePathToClipboard(repo: string, filePath: string, absolute: boolean) {
	return copyToClipboard(absolute ? path.join(repo, filePath) : filePath);
}

/**
 * Copy a string to the clipboard.
 * @param text The string.
 * @returns A promise resolving to the ErrorInfo of the executed command.
 */
export function copyToClipboard(text: string): Thenable<ErrorInfo> {
	return vscode.env.clipboard.writeText(text).then(
		() => null,
		() => t('Visual Studio Code was unable to write to the Clipboard.')
	);
}

/**
 * Construct the URL for creating a new Pull Request, and open it in the users default web browser.
 * @param config The Pull Request Provider's Configuration.
 * @param sourceOwner The owner of the repository that is the source of the Pull Request.
 * @param sourceRepo The name of the repository that is the source of the Pull Request.
 * @param sourceBranch The source branch the Pull Request should be created from.
 * @returns A promise resolving to the ErrorInfo of the executed command.
 */
export function createPullRequest(config: PullRequestConfig, sourceOwner: string, sourceRepo: string, sourceBranch: string) {
	let templateUrl;
	switch (config.provider) {
		case PullRequestProvider.Bitbucket:
			templateUrl = '$1/$2/$3/pull-requests/new?source=$2/$3::$4&dest=$5/$6::$8';
			break;
		case PullRequestProvider.Custom:
			templateUrl = config.custom.templateUrl;
			break;
		case PullRequestProvider.GitHub:
			templateUrl = '$1/$5/$6/compare/$8...$2:$4';
			break;
		case PullRequestProvider.GitLab:
			templateUrl = '$1/$2/$3/-/merge_requests/new?merge_request[source_branch]=$4&merge_request[target_branch]=$8' +
				(config.destProjectId !== '' ? '&merge_request[target_project_id]=$7' : '');
			break;
	}

	const urlFieldValues = [
		config.hostRootUrl,
		sourceOwner, sourceRepo, sourceBranch,
		config.destOwner, config.destRepo, config.destProjectId, config.destBranch
	];

	const url = templateUrl.replace(/\$([1-8])/g, (_, index) => urlFieldValues[parseInt(index) - 1]);

	return openExternalUrl(url, t('Pull Request URL'));
}

/**
 * Open the Visual Studio Code Settings Editor to the GitNext Extension Settings.
 * @returns A promise resolving to the ErrorInfo of the executed command.
 */
export function openExtensionSettings(): Thenable<ErrorInfo> {
	return vscode.commands.executeCommand('workbench.action.openSettings', '@ext:aimdev.gitnext').then(
		() => null,
		() => t('Visual Studio Code was unable to open the GitNext Extension Settings.')
	);
}

const UPDATABLE_EXTENSION_SETTINGS: { readonly [key: string]: ReadonlyArray<string | boolean> } = {
	'ai.commitMessage.enabled': [true, false],
	'ai.explainCommit.enabled': [true, false],
	'ai.provider': AI_PROVIDER_VALUES,
	'commitRow.actionsPosition': ROW_ACTIONS_POSITIONS,
	'diff.hideUnchangedRegions': [true, false],
	'graph.colourPreset': GRAPH_COLOUR_PRESET_NAMES,
	'graph.density': ['Comfortable', 'Compact'],
	'graph.freezeColumnHeaders': [true, false],
	'graph.freezeFooter': [true, false],
	'graph.nodeStyle': ['Dot', 'Avatar'],
	'integrations.pullRequestStatus.enabled': [true, false],
	'graph.style': ['rounded', 'angular'],
	'language': ['Auto', 'English', 'Simplified Chinese'],
	'statusBarItemDisplay': ['Icon & Text', 'Icon', 'Text']
};

function updateConfigResilient(config: vscode.WorkspaceConfiguration, key: string, value: unknown, allowWorkspaceFallback: boolean): Promise<boolean> {
	if (!config || typeof config.update !== 'function') return Promise.resolve(false);
	try {
		const primaryTarget = getSettingTarget(config, key);
		return Promise.resolve(config.update(key, value, primaryTarget)).then(
			() => true,
			() => {
				if (allowWorkspaceFallback && primaryTarget === vscode.ConfigurationTarget.Global && Array.isArray(vscode.workspace.workspaceFolders) && vscode.workspace.workspaceFolders.length > 0) {
					try {
						return Promise.resolve(config.update(key, value, vscode.ConfigurationTarget.Workspace)).then(() => true, () => false);
					} catch (_) {
						return false;
					}
				}
				return false;
			}
		);
	} catch (_) {
		return Promise.resolve(false);
	}
}

function syncEditorHideUnchangedRegions(enabled: boolean): Promise<void> {
	const diffConfig = vscode.workspace.getConfiguration('diffEditor');
	if (!diffConfig || typeof diffConfig.update !== 'function') return Promise.resolve();
	const current = typeof diffConfig.get === 'function' ? diffConfig.get<boolean>('hideUnchangedRegions.enabled', false) : undefined;
	if (current === enabled) return Promise.resolve();
	return updateConfigResilient(diffConfig, 'hideUnchangedRegions.enabled', enabled, true).then(() => { });
}

let syncingHideUnchangedDepth = 0;
export function isInternalHideUnchangedWrite() {
	return syncingHideUnchangedDepth > 0;
}

export async function setDiffHideUnchangedRegions(enabled: boolean): Promise<void> {
	syncingHideUnchangedDepth++;
	try {
		const gitNextConfig = vscode.workspace.getConfiguration('gitnext');
		const wrote = await updateConfigResilient(gitNextConfig, 'diff.hideUnchangedRegions', enabled, true);
		await saveSettingFallback('diff.hideUnchangedRegions', wrote ? undefined : enabled);
		await syncEditorHideUnchangedRegions(enabled);
	} finally {
		const timer = setTimeout(() => {
			if (syncingHideUnchangedDepth > 0) syncingHideUnchangedDepth--;
		}, 50);
		if (typeof timer === 'object' && timer !== null && typeof timer.unref === 'function') {
			timer.unref();
		}
	}
}

export async function syncDiffHideUnchanged(onlyChanges?: boolean): Promise<void> {
	if (typeof onlyChanges === 'boolean') {
		await setDiffHideUnchangedRegions(onlyChanges);
		return;
	}
	const fallback = getSettingFallback<boolean>('diff.hideUnchangedRegions');
	if (typeof fallback === 'boolean') {
		await syncEditorHideUnchangedRegions(fallback);
		return;
	}
	const gitNextConfig = vscode.workspace.getConfiguration('gitnext');
	const inspected = gitNextConfig && typeof gitNextConfig.inspect === 'function' ? gitNextConfig.inspect<boolean>('diff.hideUnchangedRegions') : undefined;
	if (typeof inspected !== 'undefined' && (typeof inspected.workspaceFolderValue === 'boolean' || typeof inspected.workspaceValue === 'boolean' || typeof inspected.globalValue === 'boolean')) {
		await syncEditorHideUnchangedRegions(!!gitNextConfig.get('diff.hideUnchangedRegions', false));
	}
}

/**
 * Get the scope in which an Extension Setting should be updated (the workspace if it's already set there, otherwise user settings).
 */
export function getSettingTarget(config: vscode.WorkspaceConfiguration, key: string) {
	if (key.startsWith('ai.')) return vscode.ConfigurationTarget.Global;
	const values = config.inspect(key);
	return typeof values !== 'undefined' && typeof values.workspaceValue !== 'undefined' ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
}

/**
 * Update one of the Extension Settings that can be changed from the Repository Settings Widget (globally, or in the workspace if overridden there).
 * @param key The key of the Extension Setting (without the `gitnext.` prefix).
 * @param value The new value of the Extension Setting.
 * @returns A promise resolving to the ErrorInfo of the executed command.
 */
export function updateExtensionSetting(key: string, value: string | boolean | ReadonlyArray<string>): Thenable<ErrorInfo> {
	let normalisedValue: string | boolean | ReadonlyArray<string> = value;
	if (key === 'commitDetailsView.actions' || key === 'commitRow.actions') {
		if (!Array.isArray(value) || value.length > COMMIT_ACTION_IDS.length || !value.every((item) => typeof item === 'string' && COMMIT_ACTION_IDS.includes(item))) {
			return Promise.resolve(t('The Extension Setting "{0}" can\'t be set to "{1}".', 'gitnext.' + key, JSON.stringify(value)));
		}
		normalisedValue = Array.from(new Set(value));
	} else if (key === 'ai.model' || key === 'ai.baseUrl') {
		if (typeof value !== 'string' || value.length > 512) {
			return Promise.resolve(t('The Extension Setting "{0}" can\'t be set to "{1}".', 'gitnext.' + key, String(value)));
		}
		const trimmed = value.trim();
		if (key === 'ai.baseUrl' && trimmed !== '') {
			let validUrl = /^https?:\/\//i.test(trimmed);
			if (validUrl) {
				try {
					const parsed = new URL(trimmed);
					validUrl = (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.host !== '';
				} catch (_) {
					validUrl = false;
				}
			}
			if (!validUrl) {
				return Promise.resolve(t('The base URL of the API must start with https:// or http:// (in the "gitnext.ai.baseUrl" setting).'));
			}
		}
		normalisedValue = trimmed;
	} else {
		const values = UPDATABLE_EXTENSION_SETTINGS[key];
		if (typeof values === 'undefined' || Array.isArray(value) || !values.includes(<string | boolean>value)) {
			return Promise.resolve(t('The Extension Setting "{0}" can\'t be set to "{1}".', 'gitnext.' + key, String(value)));
		}
	}
	if (key === 'diff.hideUnchangedRegions') {
		return setDiffHideUnchangedRegions(<boolean>normalisedValue).then(() => null);
	}
	const config = vscode.workspace.getConfiguration('gitnext');
	if (key === 'commitDetailsView.actions' || key === 'commitRow.actions' || key === 'commitRow.actionsPosition') {
		return updateConfigResilient(config, key, normalisedValue, true).then(async (wrote) => {
			await saveSettingFallback(key, wrote ? undefined : normalisedValue);
			return null;
		});
	}
	return updateConfigResilient(config, key, normalisedValue, !key.startsWith('ai.')).then(
		(wrote) => wrote ? null : t('Visual Studio Code was unable to update the Extension Setting "{0}".', 'gitnext.' + key)
	);
}

/**
 * Open an External URL using the default application.
 * @param url The URL for Visual Studio Code to open.
 * @param type The type of URL being opened (defaults to "External URL").
 * @returns A promise resolving to the ErrorInfo of the executed command.
 */
export function openExternalUrl(url: string, type: string = t('External URL')): Thenable<ErrorInfo> {
	const getErrorMessage = () => t('Visual Studio Code was unable to open the {0}: {1}', type, url);
	try {
		return vscode.env.openExternal(vscode.Uri.parse(url)).then(
			(success) => success ? null : getErrorMessage(),
			getErrorMessage
		);
	} catch (_) {
		return Promise.resolve(getErrorMessage());
	}
}

/**
 * Open a file within a repository in Visual Studio Code.
 * @param repo The repository the file is contained in.
 * @param filePath The relative path of the file within the repository.
 * @param hash An optional commit hash where the file is known to have existed.
 * @param dataSource An optional DataSource instance, that's used to check if the file has been renamed.
 * @param viewColumn An optional ViewColumn that the file should be opened in.
 * @returns A promise resolving to the ErrorInfo of the executed command.
 */
export async function openFile(repo: string, filePath: string, hash: string | null = null, dataSource: DataSource | null = null, viewColumn: vscode.ViewColumn | null = null) {
	let newFilePath = filePath;
	let newAbsoluteFilePath = path.join(repo, newFilePath);
	let fileExists = await doesFileExist(newAbsoluteFilePath);
	if (!fileExists && hash !== null && dataSource !== null) {
		const renamedFilePath = await dataSource.getNewPathOfRenamedFile(repo, hash, filePath);
		if (renamedFilePath !== null) {
			const renamedAbsoluteFilePath = path.join(repo, renamedFilePath);
			if (await doesFileExist(renamedAbsoluteFilePath)) {
				newFilePath = renamedFilePath;
				newAbsoluteFilePath = renamedAbsoluteFilePath;
				fileExists = true;
			}
		}
	}

	if (fileExists) {
		return vscode.commands.executeCommand('vscode.open', vscode.Uri.file(newAbsoluteFilePath), {
			preview: true,
			viewColumn: viewColumn === null ? getConfig().openNewTabEditorGroup : viewColumn
		}).then(
			() => null,
			() => t('Visual Studio Code was unable to open {0}.', newFilePath)
		);
	} else {
		return t('The file {0} doesn\'t currently exist in this repository.', newFilePath);
	}
}

/**
 * Open the Visual Studio Code Diff View for a specific Git file change.
 * @param repo The repository the file is contained in.
 * @param fromHash The revision of the left-side of the Diff View.
 * @param toHash The revision of the right-side of the Diff View.
 * @param oldFilePath The relative path of the left-side file within the repository.
 * @param newFilePath The relative path of the right-side file within the repository.
 * @param type The Git file status of the change.
 * @param lines The lines (of the right-side file) to select, or NULL.
 * @returns A promise resolving to the ErrorInfo of the executed command.
 */
export function viewDiff(repo: string, fromHash: string, toHash: string, oldFilePath: string, newFilePath: string, type: GitFileStatus, lines: GitLineRange | null = null, onlyChanges?: boolean): Thenable<ErrorInfo> {
	if (type !== GitFileStatus.Untracked) {
		let abbrevFromHash = abbrevCommit(fromHash), abbrevToHash = toHash !== UNCOMMITTED ? abbrevCommit(toHash) : t('Present'), pathComponents = newFilePath.split('/');
		let desc = fromHash === toHash
			? fromHash === UNCOMMITTED
				? t('Uncommitted')
				: (type === GitFileStatus.Added ? t('Added in {0}', abbrevToHash) : type === GitFileStatus.Deleted ? t('Deleted in {0}', abbrevToHash) : abbrevFromHash + '^ ↔ ' + abbrevToHash)
			: (type === GitFileStatus.Added ? t('Added between {0} & {1}', abbrevFromHash, abbrevToHash) : type === GitFileStatus.Deleted ? t('Deleted between {0} & {1}', abbrevFromHash, abbrevToHash) : abbrevFromHash + ' ↔ ' + abbrevToHash);
		let title = pathComponents[pathComponents.length - 1] + ' (' + desc + ')';
		if (fromHash === UNCOMMITTED) fromHash = 'HEAD';

		const openDiff = () => vscode.commands.executeCommand('vscode.diff', encodeDiffDocUri(repo, oldFilePath, fromHash === toHash ? fromHash + '^' : fromHash, type, DiffSide.Old), encodeDiffDocUri(repo, newFilePath, toHash, type, DiffSide.New), title, {
			preview: true,
			viewColumn: getConfig().openNewTabEditorGroup,
			...getLinesSelection(lines)
		}).then(
			() => null,
			() => t('Visual Studio Code was unable to load the diff editor for {0}.', newFilePath)
		);
		const gitNextConfig = vscode.workspace.getConfiguration('gitnext');
		const inspected = gitNextConfig && typeof gitNextConfig.inspect === 'function' ? gitNextConfig.inspect<boolean>('diff.hideUnchangedRegions') : undefined;
		const hasExplicitSetting = typeof getSettingFallback<boolean>('diff.hideUnchangedRegions') === 'boolean' || (typeof inspected !== 'undefined' && (typeof inspected.workspaceFolderValue === 'boolean' || typeof inspected.workspaceValue === 'boolean' || typeof inspected.globalValue === 'boolean'));
		if (typeof onlyChanges === 'boolean' || hasExplicitSetting) {
			return syncDiffHideUnchanged(onlyChanges).then(openDiff);
		}
		return openDiff();
	} else {
		return openFile(repo, newFilePath);
	}
}

/**
 * Open the Visual Studio Code Diff View to display the changes of a file between a commit hash and the working tree.
 * @param repo The repository the file is contained in.
 * @param hash The revision of the left-side of the Diff View.
 * @param filePath The relative path of the file within the repository.
 * @param dataSource A DataSource instance, that's used to check if the file has been renamed.
 * @returns A promise resolving to the ErrorInfo of the executed command.
 */
export async function viewDiffWithWorkingFile(repo: string, hash: string, filePath: string, dataSource: DataSource) {
	let newFilePath = filePath;
	let fileExists = await doesFileExist(path.join(repo, newFilePath));
	if (!fileExists) {
		const renamedFilePath = await dataSource.getNewPathOfRenamedFile(repo, hash, filePath);
		if (renamedFilePath !== null && await doesFileExist(path.join(repo, renamedFilePath))) {
			newFilePath = renamedFilePath;
			fileExists = true;
		}
	}

	const type = fileExists
		? filePath === newFilePath
			? GitFileStatus.Modified
			: GitFileStatus.Renamed
		: GitFileStatus.Deleted;

	return viewDiff(repo, hash, UNCOMMITTED, filePath, newFilePath, type);
}

/**
 * Open a Visual Studio Code Editor (readonly) for a file a specific Git revision.
 * @param repo The repository the file is contained in.
 * @param hash The revision of the file.
 * @param filePath The relative path of the file within the repository.
 * @param lines The lines to select, or NULL.
 * @returns A promise resolving to the ErrorInfo of the executed command.
 */
export function viewFileAtRevision(repo: string, hash: string, filePath: string, lines: GitLineRange | null = null) {
	const pathComponents = filePath.split('/');
	const title = abbrevCommit(hash) + ': ' + pathComponents[pathComponents.length - 1];

	return vscode.commands.executeCommand('vscode.open', encodeDiffDocUri(repo, filePath, hash, GitFileStatus.Modified, DiffSide.New).with({ path: title }), {
		preview: true,
		viewColumn: getConfig().openNewTabEditorGroup,
		...getLinesSelection(lines)
	}).then(
		() => null,
		() => t('Visual Studio Code was unable to open {0} at commit {1}.', filePath, abbrevCommit(hash))
	);
}

/**
 * Get the lines of a selection in an editor (the line the cursor is on, if nothing is selected). A selection ending at the start of a line
 * doesn't include that line.
 * @param selection The selection.
 * @returns The lines (1-based).
 */
export function getSelectedLines(selection: vscode.Selection): GitLineRange {
	const start = selection.start.line + 1;
	return { start: start, end: Math.max(start, selection.end.line + (selection.end.character === 0 && selection.end.line > selection.start.line ? 0 : 1)) };
}

/**
 * Get the options of an editor that select lines.
 * @param lines The lines (1-based), or NULL.
 * @returns The options (none if no lines are selected).
 */
function getLinesSelection(lines: GitLineRange | null): { selection?: vscode.Range } {
	return lines !== null ? { selection: new vscode.Range(lines.start - 1, 0, lines.end - 1, 0) } : {};
}

/**
 * Open the Visual Studio Code Source Control View.
 * @returns A promise resolving to the ErrorInfo of the executed command.
 */
/**
 * Open a folder (e.g. a worktree) in a new Visual Studio Code window.
 * @param folderPath The path of the folder.
 * @returns A promise resolving to the ErrorInfo of the executed command.
 */
export function openFolderInNewWindow(folderPath: string): Thenable<ErrorInfo> {
	return vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(folderPath), { forceNewWindow: true }).then(
		() => null,
		() => t('Visual Studio Code was unable to open the folder "{0}".', folderPath)
	);
}

export function viewScm(): Thenable<ErrorInfo> {
	return vscode.commands.executeCommand('workbench.view.scm').then(
		() => null,
		() => t('Visual Studio Code was unable to open the Source Control View.')
	);
}

export interface ScmInputBoxTarget {
	readonly repo: string;
	readonly inputBox: { value: string };
}

/**
 * Get the repositories currently exposed by Visual Studio Code's built-in Git extension (`vscode.git`).
 */
export async function getGitExtensionRepositories(): Promise<{ rootUri: vscode.Uri, inputBox: { value: string }, ui?: { selected?: boolean } }[]> {
	const extensions: any = (vscode as any).extensions;
	if (typeof extensions !== 'object' || extensions === null || typeof extensions.getExtension !== 'function') return [];
	const gitExt = extensions.getExtension('vscode.git');
	if (!gitExt) return [];
	try {
		const exports = gitExt.isActive ? gitExt.exports : await gitExt.activate();
		const api = exports && typeof exports.getAPI === 'function' ? exports.getAPI(1) : null;
		return api && Array.isArray(api.repositories) ? api.repositories : [];
	} catch (_) {
		return [];
	}
}

function sameRepoPath(a: string, b: string) {
	const normA = a.replace(FS_REGEX, '/').replace(/\/+$/, ''), normB = b.replace(FS_REGEX, '/').replace(/\/+$/, '');
	if (normA === normB || (isWindows() && normA.toLowerCase() === normB.toLowerCase())) return true;
	try {
		return fs.realpathSync(normA) === fs.realpathSync(normB);
	} catch (_) {
		return false;
	}
}

/**
 * Find the Source Control input box for a repository, set its commit message, and optionally focus the Source Control View.
 */
export async function fillScmCommitMessage(repo: string, message: string, openScm: boolean): Promise<{ filled: boolean, error: ErrorInfo }> {
	const repositories = await getGitExtensionRepositories();
	const matched = repositories.find((r) => r && r.rootUri && r.inputBox && sameRepoPath(getPathFromUri(r.rootUri), repo));
	if (!matched) {
		return { filled: false, error: null };
	}
	matched.inputBox.value = message;
	if (openScm) {
		const error = await viewScm();
		return { filled: true, error: error };
	}
	return { filled: true, error: null };
}

/**
 * Open a new terminal, set up the Git executable, and optionally run a command.
 * @param cwd The working directory for the terminal.
 * @param gitPath The path of the Git executable.
 * @param command The command to run.
 * @param name The name for the terminal.
 */
export function openGitTerminal(cwd: string, gitPath: string, command: string | null, name: string) {
	let p = process.env['PATH'] || '', sep = isWindows() ? ';' : ':';
	if (p !== '' && !p.endsWith(sep)) p += sep;
	p += path.dirname(gitPath);

	const options: vscode.TerminalOptions = {
		cwd: cwd,
		name: 'GitNext: ' + name,
		env: { 'PATH': p }
	};
	const shell = getConfig().integratedTerminalShell;
	if (shell !== '') options.shellPath = shell;

	const terminal = vscode.window.createTerminal(options);
	if (command !== null) {
		terminal.sendText('git ' + command);
	}
	terminal.show();
}

/**
 * Check whether GitNext is running on a Windows-based platform.
 * @returns TRUE => Windows-based platform, FALSE => Not a Windows-based platform.
 */
function isWindows() {
	return process.platform === 'win32' || process.env.OSTYPE === 'cygwin' || process.env.OSTYPE === 'msys';
}


/* Visual Studio Code API Wrappers */

/**
 * Show a Visual Studio Code Information Message Dialog with the specified message.
 * @param message The message to show.
 */
export function showInformationMessage(message: string) {
	return vscode.window.showInformationMessage(message).then(() => { }, () => { });
}

/**
 * Show a Visual Studio Code Error Message Dialog with the specified message.
 * @param message The message to show.
 */
export function showErrorMessage(message: string) {
	return vscode.window.showErrorMessage(message).then(() => { }, () => { });
}


/* Promise Methods */

/**
 * Evaluate promises in parallel, with at most `maxParallel` running at any point in time.
 * @param data The array of elements to be mapped via promises.
 * @param maxParallel The maximum number of promises to run at any point in time.
 * @param createPromise A function that creates a promise from an element of `data`.
 * @returns A result array evaluated by mapping promises generated from `data`.
 */
export function evalPromises<X, Y>(data: X[], maxParallel: number, createPromise: (val: X) => Promise<Y>) {
	return new Promise<Y[]>((resolve, reject) => {
		if (data.length === 1) {
			createPromise(data[0]).then(v => resolve([v])).catch(() => reject());
		} else if (data.length === 0) {
			resolve([]);
		} else {
			let results: Y[] = new Array(data.length), nextPromise = 0, rejected = false, completed = 0;
			function startNext() {
				let cur = nextPromise;
				nextPromise++;
				createPromise(data[cur]).then(result => {
					if (!rejected) {
						results[cur] = result;
						completed++;
						if (nextPromise < data.length) startNext();
						else if (completed === data.length) resolve(results);
					}
				}).catch(() => {
					reject();
					rejected = true;
				});
			}
			for (let i = 0; i < maxParallel && i < data.length; i++) startNext();
		}
	});
}

export interface SpawnOutputOptions {
	readonly maxBytes?: number;
	readonly cancellation?: {
		readonly isCancellationRequested: boolean;
		onCancellationRequested: (listener: () => any) => { dispose: () => any };
	} | null;
}

/**
 * Resolve the output of a spawned child process.
 * @param cmd The Child Process.
 * @param options Optional byte limit & cancellation token.
 * @returns Promise that resolves to [{code, error}, stdout, stderr]
 */
export function resolveSpawnOutput(cmd: cp.ChildProcess, options?: SpawnOutputOptions) {
	const maxBytes = options && typeof options.maxBytes === 'number' ? options.maxBytes : 0;
	const cancellation = options && options.cancellation ? options.cancellation : null;
	const killProcess = () => {
		if (typeof cmd.kill === 'function') cmd.kill();
	};
	let capped = false;
	const cancelDisposable = cancellation !== null ? cancellation.onCancellationRequested(killProcess) : null;
	if (cancellation !== null && cancellation.isCancellationRequested) killProcess();

	return Promise.all([
		new Promise<{ code: number | null, error: Error | null }>((resolve) => {
			// status promise
			let resolved = false;
			cmd.on('error', (error) => {
				if (resolved) return;
				resolve({ code: -1, error: error });
				resolved = true;
			});
			cmd.on('exit', (code) => {
				if (resolved) return;
				resolve({ code: capped && code === null ? 0 : code, error: null });
				resolved = true;
			});
		}),
		new Promise<Buffer>((resolve) => {
			// stdout promise
			let buffers: Buffer[] = [], total = 0;
			cmd.stdout!.on('data', (b: Buffer) => {
				if (capped) return;
				if (maxBytes > 0 && total + b.length >= maxBytes) {
					buffers.push(b.subarray(0, maxBytes - total));
					total = maxBytes;
					capped = true;
					killProcess();
				} else {
					buffers.push(b);
					total += b.length;
				}
			});
			cmd.stdout!.on('close', () => resolve(Buffer.concat(buffers)));
		}),
		new Promise<string>((resolve) => {
			// stderr promise
			let stderr = '';
			cmd.stderr!.on('data', (d) => {
				if (stderr.length < 65536) stderr += d;
			});
			cmd.stderr!.on('close', () => resolve(stderr));
		})
	]).finally(() => {
		if (cancelDisposable !== null) cancelDisposable.dispose();
	});
}


/* Find Git Executable */

// The following code matches the behaviour of equivalent functions in Visual Studio Code's Git Extension,
// however was rewritten to meet the needs of this extension.
// The original code has the following copyright notice "Copyright (c) 2015 - present Microsoft Corporation",
// and is licensed under the MIT License provided in ./licenses/LICENSE_MICROSOFT.
// https://github.com/microsoft/vscode/blob/473af338e1bd9ad4d9853933da1cd9d5d9e07dc9/extensions/git/src/git.ts#L44-L135

export interface GitExecutable {
	readonly path: string;
	readonly version: string;
}

/**
 * Find a Git executable that GitNext can use.
 * @param extensionState The GitNext ExtensionState instance.
 * @returns A Git executable.
 */
export async function findGit(extensionState: ExtensionState) {
	// The Git executable configured by the "git.path" setting is used if there is one (also if it was changed while Visual Studio Code
	// wasn't running), otherwise the Git executable that was used last
	const configGitPaths = getConfig().gitPaths;
	if (configGitPaths.length > 0) {
		try {
			return await getGitExecutableFromPaths(configGitPaths);
		} catch (_) { }
	}

	const lastKnownPath = extensionState.getLastKnownGitPath();
	if (lastKnownPath !== null) {
		try {
			return await getGitExecutable(lastKnownPath);
		} catch (_) { }
	}

	switch (process.platform) {
		case 'darwin':
			return findGitOnDarwin();
		case 'win32':
			return findGitOnWin32();
		default:
			return getGitExecutable('git');
	}
}

/**
 * Find a Git executable on a Darwin-based platform that GitNext can use.
 * @returns A Git executable.
 */
function findGitOnDarwin() {
	return new Promise<GitExecutable>((resolve, reject) => {
		cp.exec('which git', (err, stdout) => {
			if (err) return reject();

			const path = stdout.trim();
			if (path !== '/usr/bin/git') {
				getGitExecutable(path).then((exec) => resolve(exec), () => reject());
			} else {
				// must check if XCode is installed
				cp.exec('xcode-select -p', (err: any) => {
					if (err && err.code === 2) {
						// git is not installed, and launching /usr/bin/git will prompt the user to install it
						reject();
					} else {
						getGitExecutable(path).then((exec) => resolve(exec), () => reject());
					}
				});
			}
		});
	});
}

/**
 * Find a Git executable on a Windows-based platform that GitNext can use.
 * @returns A Git executable.
 */
function findGitOnWin32() {
	return findSystemGitWin32(process.env['ProgramW6432'])
		.then(undefined, () => findSystemGitWin32(process.env['ProgramFiles(x86)']))
		.then(undefined, () => findSystemGitWin32(process.env['ProgramFiles']))
		.then(undefined, () => findSystemGitWin32(process.env['LocalAppData'] ? path.join(process.env['LocalAppData']!, 'Programs') : undefined))
		.then(undefined, () => findGitWin32InPath());
}
function findSystemGitWin32(pathBase?: string) {
	return pathBase
		? getGitExecutable(path.join(pathBase, 'Git', 'cmd', 'git.exe'))
		: Promise.reject<GitExecutable>();
}
async function findGitWin32InPath() {
	let dirs = (process.env['PATH'] || '').split(';');
	dirs.unshift(process.cwd());

	for (let i = 0; i < dirs.length; i++) {
		let file = path.join(dirs[i], 'git.exe');
		if (await isExecutable(file)) {
			try {
				return await getGitExecutable(file);
			} catch (_) { }
		}
	}
	return Promise.reject<GitExecutable>();
}

/**
 * Checks whether a path is an executable (a file that's not a symbolic link).
 * @param path The path to test.
 * @returns TRUE => Executable, FALSE => Not an Executable.
 */
function isExecutable(path: string) {
	return new Promise<boolean>(resolve => {
		fs.stat(path, (err, stat) => {
			resolve(!err && (stat.isFile() || stat.isSymbolicLink()));
		});
	});
}

/**
 * Tests whether the specified path corresponds to the path of a Git executable.
 * @param path The path of the Git executable.
 * @returns The GitExecutable data.
 */
export function getGitExecutable(path: string) {
	return new Promise<GitExecutable>((resolve, reject) => {
		resolveSpawnOutput(cp.spawn(path, ['--version'])).then((values) => {
			if (values[0].code === 0) {
				resolve({ path: path, version: values[1].toString().trim().replace(/^git version /, '') });
			} else {
				reject();
			}
		});
	});
}

/**
 * Tests whether one of the specified paths corresponds to the path of a Git executable.
 * @param paths The paths of possible Git executables.
 * @returns The GitExecutable data.
 */
export async function getGitExecutableFromPaths(paths: string[]): Promise<GitExecutable> {
	for (let i = 0; i < paths.length; i++) {
		try {
			return await getGitExecutable(paths[i]);
		} catch (_) { }
	}
	throw new Error('None of the provided paths are a Git executable');
}


/* Version Handling / Requirements */

export const enum GitVersionRequirement {
	FetchAndPruneTags = '2.17.0',
	GpgInfo = '2.4.0',
	PushStash = '2.13.2',
	StashStaged = '2.35.0',
	IgnoreRevsFile = '2.23.0',
	TagDetails = '1.7.8'
}

export const enum VsCodeVersionRequirement {
	Codicons = '1.42.0'
}

/**
 * Checks whether a version is at least a required version.
 * @param version The version to check.
 * @param requiredVersion The minimum required version.
 * @returns TRUE => `version` is at least `requiredVersion`, FALSE => `version` is older than `requiredVersion`.
 */
export function doesVersionMeetRequirement(version: string, requiredVersion: GitVersionRequirement | VsCodeVersionRequirement) {
	const v1 = parseVersion(version);
	const v2 = parseVersion(requiredVersion);

	if (v1 === null || v2 === null) {
		// Unable to parse a version number
		return true;
	}

	if (v1.major > v2.major) return true; // Git major version is newer
	if (v1.major < v2.major) return false; // Git major version is older

	if (v1.minor > v2.minor) return true; // Git minor version is newer
	if (v1.minor < v2.minor) return false; // Git minor version is older

	if (v1.patch > v2.patch) return true; // Git patch version is newer
	if (v1.patch < v2.patch) return false; // Git patch version is older

	return true; // Versions are the same
}

/**
 * Parse a version number from a string.
 * @param version The string version number.
 * @returns The `major`.`minor`.`patch` version numbers.
 */
function parseVersion(version: string) {
	const match = version.trim().match(/^[0-9]+(\.[0-9]+|)(\.[0-9]+|)/);
	if (match === null) {
		// Unable to find a valid version number
		return null;
	}

	const comps = match[0].split('.');
	return {
		major: parseInt(comps[0], 10),
		minor: comps.length > 1 ? parseInt(comps[1], 10) : 0,
		patch: comps.length > 2 ? parseInt(comps[2], 10) : 0
	};
}

/**
 * Construct a message that explains to the user that the Git executable is not compatible with a feature.
 * @param executable The Git executable.
 * @param version The minimum required version.
 * @param feature An optional name for the feature.
 * @returns The message for the user.
 */
export function constructIncompatibleGitVersionMessage(executable: GitExecutable, version: GitVersionRequirement, feature?: string) {
	return t('A newer version of Git (>= {0}) is required for {1}. Git {2} is currently installed. Please install a newer version of Git to use this feature.', version, feature ? feature : t('this feature'), executable.version);
}
