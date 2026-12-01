import * as vscode from 'vscode';
import { getConfig } from './config';
import { Logger } from './logger';
import { RepoChangeEvent } from './repoManager';
import { StatusBarItemDisplay } from './types';
import { Disposable } from './utils/disposable';
import { Event } from './utils/event';
import { t } from './l10n';

/**
 * Manages the GitNext Status Bar Item, which allows users to open the GitNext View from the Visual Studio Code Status Bar.
 */
export class StatusBarItem extends Disposable {
	private readonly logger: Logger;
	private readonly statusBarItem: vscode.StatusBarItem;
	private isVisible: boolean = false;
	private numRepos: number = 0;

	/**
	 * Creates the GitNext Status Bar Item.
	 * @param repoManager The GitNext RepoManager instance.
	 * @param logger The GitNext Logger instance.
	 */
	constructor(initialNumRepos: number, onDidChangeRepos: Event<RepoChangeEvent>, onDidChangeConfiguration: Event<vscode.ConfigurationChangeEvent>, logger: Logger) {
		super();
		this.logger = logger;

		const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1);
		statusBarItem.name = 'GitNext';
		statusBarItem.text = getStatusBarItemText();
		statusBarItem.tooltip = t('View GitNext');
		statusBarItem.command = 'gitnext.view';
		this.statusBarItem = statusBarItem;

		this.registerDisposables(
			onDidChangeRepos((event) => {
				this.setNumRepos(event.numRepos);
			}),
			onDidChangeConfiguration((event) => {
				if (event.affectsConfiguration('gitnext.showStatusBarItem')) {
					this.refresh();
				}
				if (event.affectsConfiguration('gitnext.statusBarItemDisplay') || event.affectsConfiguration('gitnext.ui.iconColorStyle')) {
					this.statusBarItem.text = getStatusBarItemText();
				}
				if (event.affectsConfiguration('gitnext.language')) {
					this.statusBarItem.tooltip = t('View GitNext');
				}
			}),
			statusBarItem
		);

		this.setNumRepos(initialNumRepos);
	}

	/**
	 * Sets the number of repositories known to GitNext, before refreshing the Status Bar Item.
	 * @param numRepos The number of repositories known to GitNext.
	 */
	private setNumRepos(numRepos: number) {
		this.numRepos = numRepos;
		this.refresh();
	}

	/**
	 * Show or hide the Status Bar Item according to the configured value of `gitnext.showStatusBarItem`, and the number of repositories known to GitNext.
	 */
	private refresh() {
		const shouldBeVisible = getConfig().showStatusBarItem && this.numRepos > 0;
		if (this.isVisible !== shouldBeVisible) {
			if (shouldBeVisible) {
				this.statusBarItem.show();
				this.logger.log('Showing "GitNext" Status Bar Item');
			} else {
				this.statusBarItem.hide();
				this.logger.log('Hiding "GitNext" Status Bar Item');
			}
			this.isVisible = shouldBeVisible;
		}
	}
}

/**
 * Get the text of the Status Bar Item, according to the configured value of `gitnext.statusBarItemDisplay`.
 * @returns The text, using the `gitnext-logo` icon contributed by GitNext.
 */
function getStatusBarItemText() {
	const logo = getConfig().iconColorStyle === 'colorful' ? '$(gitnext-logo-color)' : '$(gitnext-logo)';
	switch (getConfig().statusBarItemDisplay) {
		case StatusBarItemDisplay.Icon:
			return logo;
		case StatusBarItemDisplay.Text:
			return 'GitNext';
		default:
			return logo + ' GitNext';
	}
}
