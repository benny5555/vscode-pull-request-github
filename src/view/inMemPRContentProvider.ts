/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
'use strict';

import * as vscode from 'vscode';
import { FileChangeModel, InMemFileChangeModel, RemoteFileChangeModel } from './fileChangeModel';
import { RepositoryFileSystemProvider } from './repositoryFileSystemProvider';
import { GitApiImpl } from '../api/api1';
import { DiffChangeType, getModifiedContentFromDiffHunk } from '../common/diffHunk';
import { mapLineToNewText } from '../common/diffPositionMapping';
import { GitChangeType } from '../common/file';
import Logger from '../common/logger';
import { fromPRUri, PRUriParams, resolvePath, Schemes } from '../common/uri';
import { formatError } from '../common/utils';
import { CredentialStore } from '../github/credentials';
import { FolderRepositoryManager, ReposManagerState } from '../github/folderRepositoryManager';
import { PullRequestChangeEvent } from '../github/githubRepository';
import { PullRequestModel } from '../github/pullRequestModel';
import { RepositoriesManager } from '../github/repositoriesManager';

export class InMemPRFileSystemProvider extends RepositoryFileSystemProvider {
	private _prFileChangeContentProviders: { [key: number]: (uri: vscode.Uri) => Promise<string | Uint8Array> } = {};
	/** The lines of the documents that are being read again. */
	private readonly _linesBeforeUpdate = new WeakMap<vscode.TextDocument, string[]>();

	constructor(private reposManagers: RepositoriesManager, gitAPI: GitApiImpl, credentialStore: CredentialStore) {
		super(gitAPI, credentialStore);
	}

	registerTextDocumentContentProvider(
		prNumber: number,
		provider: (uri: vscode.Uri) => Promise<string | Uint8Array>,
	): vscode.Disposable {
		this._prFileChangeContentProviders[prNumber] = provider;

		return {
			dispose: () => {
				if (this._prFileChangeContentProviders[prNumber] === provider) {
					delete this._prFileChangeContentProviders[prNumber];
				}
			},
		};
	}

	/**
	 * Shows the latest commits in the open documents of pull requests that were pushed to or have another base. Their editors
	 * only read the documents again, so they keep their tab, focus, selection, scroll position and unsent comments.
	 */
	async updateDocuments(changes: readonly PullRequestChangeEvent[]): Promise<void> {
		await Promise.all(changes.flatMap(({ model, event }) =>
			model instanceof PullRequestModel && (event.head || event.base) ? [this.updatePullRequestDocuments(model)] : []));
	}

	private async updatePullRequestDocuments(pr: PullRequestModel): Promise<void> {
		const folderRepositoryManager = this.reposManagers.folderManagers.find(manager => manager.gitHubRepositories.includes(pr.githubRepository));
		if (!folderRepositoryManager || pr.equals(folderRepositoryManager.activePullRequest)) {
			return;
		}
		const { rootUri } = folderRepositoryManager.repository;
		const documents = vscode.workspace.textDocuments.flatMap(document => {
			const { uri } = document;
			const params = uri.scheme === Schemes.Pr ? fromPRUri(uri) : undefined;
			const isInFolder = params && [params.fileName, params.previousFileName].some(fileName =>
				fileName !== undefined && vscode.Uri.file(resolvePath(rootUri, fileName)).path === uri.path);
			return isInFolder && params.prNumber === pr.number ? [{ document, fileName: params.fileName }] : [];
		});
		if (!documents.length) {
			return;
		}
		try {
			const fileNames = new Set((await PullRequestModel.getChangeModels(folderRepositoryManager, pr)).map(change => change.fileName));
			this.registerTextDocumentContentProvider(pr.number, uri => providePullRequestDocument(folderRepositoryManager, pr, uri));
			const changedDocuments = documents.filter(({ fileName }) => fileNames.has(fileName)).map(({ document }) => document);
			changedDocuments.forEach(document => this._linesBeforeUpdate.set(document, getLines(document)));
			this._onDidChangeFile.fire(changedDocuments.map(({ uri }) => ({ type: vscode.FileChangeType.Changed, uri })));
		} catch (e) {
			Logger.error(`Failed to update the open documents of pull request #${pr.number}: ${formatError(e)}`, 'PR');
		}
	}

	/**
	 * Keeps the editors of an updated document on the same text. VS Code replaces everything between the first and the last
	 * change at once, which loses the selections in between, and leaves the editors scrolled to the same line number.
	 */
	keepEditorPositions({ document }: vscode.TextDocumentChangeEvent): void {
		const oldLines = this._linesBeforeUpdate.get(document);
		if (!oldLines) {
			return;
		}
		this._linesBeforeUpdate.delete(document);
		const newLines = getLines(document);
		const move = (position: vscode.Position) => position.with(mapLineToNewText(position.line, oldLines, newLines));
		// The editors still have the positions from before the update: VS Code sends their new positions after the new text.
		for (const editor of vscode.window.visibleTextEditors.filter(editor => editor.document === document)) {
			const top = editor.visibleRanges[0].start.line;
			const bottom = editor.visibleRanges[editor.visibleRanges.length - 1].end.line;
			editor.selections = editor.selections.map(({ anchor, active }) => new vscode.Selection(move(anchor), move(active)));
			const newTop = mapLineToNewText(top, oldLines, newLines);
			if (newTop !== top) {
				const line = newTop + Math.min(Math.floor((bottom - top) / 2), getLinesAboveRevealedLine(document));
				editor.revealRange(new vscode.Range(line, 0, line, 0), vscode.TextEditorRevealType.AtTop);
			}
		}
	}

	private waitForGitHubRepos(folderRepositoryManager: FolderRepositoryManager, milliseconds: number) {
		return new Promise<void>(resolve => {
			const timeout = setTimeout(() => {
				disposable.dispose();
				resolve();
			}, milliseconds);
			const disposable = folderRepositoryManager.onDidLoadRepositories(e => {
				if (e === ReposManagerState.RepositoriesLoaded) {
					clearTimeout(timeout);
					disposable.dispose();
					resolve();
				}
			});
		});
	}

	private async tryRegisterNewProvider(uri: vscode.Uri, prUriParams: PRUriParams) {
		await this.waitForAuth();
		if ((this.gitAPI.state !== 'initialized') || (this.gitAPI.repositories.length === 0)) {
			await this.waitForRepos(4000);
		}
		const folderRepositoryManager = this.reposManagers.getManagerForFile(uri);
		if (!folderRepositoryManager) {
			return;
		}
		let repo = folderRepositoryManager.findRepo(repo => repo.remote.remoteName === prUriParams.remoteName);
		if (!repo) {
			// Depending on the git provider, we might not have a GitHub repo right away, even if we already have git repos.
			// This can take a long time.
			await this.waitForGitHubRepos(folderRepositoryManager, 10000);
			repo = folderRepositoryManager.findRepo(repo => repo.remote.remoteName === prUriParams.remoteName);
		}
		if (!repo) {
			return;
		}
		const pr = await folderRepositoryManager.resolvePullRequest(repo.remote.owner, repo.remote.repositoryName, prUriParams.prNumber);
		if (!pr) {
			return;
		}
		this.registerTextDocumentContentProvider(pr.number, uri => providePullRequestDocument(folderRepositoryManager, pr, uri));
	}

	private async readFileWithProvider(uri: vscode.Uri, prNumber: number): Promise<Uint8Array | undefined> {
		const provider = this._prFileChangeContentProviders[prNumber];
		if (provider) {
			const content = await provider(uri);
			if (typeof content === 'string') {
				return new TextEncoder().encode(content);
			} else {
				return content;
			}
		}
	}

	async readFile(uri: vscode.Uri): Promise<Uint8Array> {
		const prUriParams = fromPRUri(uri);
		if (!prUriParams || (prUriParams.prNumber === undefined)) {
			return new TextEncoder().encode('');
		}
		if (prUriParams.submoduleContent !== undefined) {
			return new TextEncoder().encode(prUriParams.submoduleContent);
		}
		const providerResult = await this.readFileWithProvider(uri, prUriParams.prNumber);
		if (providerResult) {
			return providerResult;
		}

		await this.tryRegisterNewProvider(uri, prUriParams);
		return (await this.readFileWithProvider(uri, prUriParams.prNumber)) ?? new TextEncoder().encode('');
	}
}

function getLines(document: vscode.TextDocument): string[] {
	return document.getText().split(/\r?\n/);
}

/** How many lines VS Code keeps visible above a line that is revealed at the top of an editor. */
function getLinesAboveRevealedLine(document: vscode.TextDocument): number {
	const config = vscode.workspace.getConfiguration('editor', document);
	return Math.max(config.get<number>('cursorSurroundingLines')!, config.get<boolean>('stickyScroll.enabled') ? config.get<number>('stickyScroll.maxLineCount')! : 0);
}

let inMemPRFileSystemProvider: InMemPRFileSystemProvider | undefined;

export function getInMemPRFileSystemProvider(initialize?: { reposManager: RepositoriesManager, gitAPI: GitApiImpl, credentialStore: CredentialStore }): InMemPRFileSystemProvider | undefined {
	if (!inMemPRFileSystemProvider && initialize) {
		inMemPRFileSystemProvider = new InMemPRFileSystemProvider(initialize.reposManager, initialize.gitAPI, initialize.credentialStore);
	}
	return inMemPRFileSystemProvider;
}

/**
 * Provides a file as it is in the latest commits of the pull request, rather than in the commits from when its document was
 * opened, which are in the uri. The documents of a checked out pull request compare the exact commits in their uri instead.
 */
export async function providePullRequestDocument(folderRepoManager: FolderRepositoryManager, pullRequestModel: PullRequestModel, uri: vscode.Uri): Promise<string | Uint8Array> {
	const params = fromPRUri(uri);
	if (!params) {
		return '';
	}
	const fileChange = (await PullRequestModel.getChangeModels(folderRepoManager, pullRequestModel)).find(change => change.fileName === params.fileName);
	if (!fileChange) {
		Logger.appendLine(`Can not find content for document ${uri.toString()}`, 'PR');
		return '';
	}
	const commits = pullRequestModel.equals(folderRepoManager.activePullRequest)
		? undefined
		: { baseCommit: fileChange.change.baseCommit, headCommit: pullRequestModel.head!.sha };
	return provideDocumentContentForChangeModel(folderRepoManager, pullRequestModel, { ...params, ...commits }, fileChange);
}

export async function provideDocumentContentForChangeModel(folderRepoManager: FolderRepositoryManager, pullRequestModel: PullRequestModel, params: PRUriParams, fileChange: FileChangeModel): Promise<string | Uint8Array> {
	if (
		(params.isBase && fileChange.status === GitChangeType.ADD) ||
		(!params.isBase && fileChange.status === GitChangeType.DELETE)
	) {
		return '';
	}

	if (fileChange.submoduleChange) {
		return params.isBase ? fileChange.submoduleChange.base : fileChange.submoduleChange.head;
	}

	const diffHunks = await fileChange.diffHunks();
	let inMemNeedsFullFile = false;
	if (fileChange instanceof InMemFileChangeModel) {
		// Partial or looks like binary.
		inMemNeedsFullFile = await fileChange.isPartial();
	}

	if ((fileChange instanceof RemoteFileChangeModel) || ((fileChange instanceof InMemFileChangeModel) && inMemNeedsFullFile)) {
		try {
			if (params.isBase) {
				return pullRequestModel.githubRepository.getFile(
					fileChange.previousFileName || fileChange.fileName,
					params.baseCommit,
				);
			} else {
				return pullRequestModel.githubRepository.getFile(fileChange.fileName, params.headCommit);
			}
		} catch (e) {
			Logger.error(`Fetching file content failed: ${e}`, 'PR');
			vscode.window
				.showWarningMessage(
					'Opening this file locally failed. Would you like to view it on GitHub?',
					'Open on GitHub',
				)
				.then(result => {
					if ((result === 'Open on GitHub') && fileChange.blobUrl) {
						vscode.commands.executeCommand('vscode.open', vscode.Uri.parse(fileChange.blobUrl));
					}
				});
			return '';
		}
	}

	if (fileChange instanceof InMemFileChangeModel) {
		const readContentFromDiffHunk =
			fileChange.status === GitChangeType.ADD || fileChange.status === GitChangeType.DELETE;

		if (readContentFromDiffHunk) {
			if (params.isBase) {
				// left
				const left: string[] = [];
				for (let i = 0; i < diffHunks.length; i++) {
					for (let j = 0; j < diffHunks[i].diffLines.length; j++) {
						const diffLine = diffHunks[i].diffLines[j];
						if (diffLine.type === DiffChangeType.Add) {
							// nothing
						} else if (diffLine.type === DiffChangeType.Delete) {
							left.push(diffLine.text);
						} else if (diffLine.type === DiffChangeType.Control) {
							// nothing
						} else {
							left.push(diffLine.text);
						}
					}
				}

				return left.join('\n');
			} else {
				const right: string[] = [];
				for (let i = 0; i < diffHunks.length; i++) {
					for (let j = 0; j < diffHunks[i].diffLines.length; j++) {
						const diffLine = diffHunks[i].diffLines[j];
						if (diffLine.type === DiffChangeType.Add) {
							right.push(diffLine.text);
						} else if (diffLine.type === DiffChangeType.Delete) {
							// nothing
						} else if (diffLine.type === DiffChangeType.Control) {
							// nothing
						} else {
							right.push(diffLine.text);
						}
					}
				}

				return right.join('\n');
			}
		} else {
			const originalFileName =
				fileChange.status === GitChangeType.RENAME ? fileChange.previousFileName : fileChange.fileName;
			const originalFilePath = vscode.Uri.joinPath(
				folderRepoManager.repository.rootUri,
				originalFileName!,
			);
			const originalContent = await folderRepoManager.repository.show(
				params.baseCommit,
				originalFilePath.fsPath,
			);

			if (params.isBase) {
				return originalContent;
			} else {
				return getModifiedContentFromDiffHunk(originalContent, fileChange.patch);
			}
		}
	}

	return '';
}