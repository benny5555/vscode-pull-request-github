/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import { createSandbox, SinonSandbox, SinonStub } from 'sinon';
import * as vscode from 'vscode';
import { GitApiImpl } from '../../api/api1';
import { GitHubServerType } from '../../common/authentication';
import { DiffSide, IReviewThread, SubjectType } from '../../common/comment';
import { GitChangeType } from '../../common/file';
import { Protocol } from '../../common/protocol';
import { GitHubRemote } from '../../common/remote';
import { fromPRUri, Schemes, toPRUri } from '../../common/uri';
import { CredentialStore } from '../../github/credentials';
import { FolderRepositoryManager } from '../../github/folderRepositoryManager';
import { IRawFileChange, PRType } from '../../github/interface';
import { GHPRCommentThread } from '../../github/prComment';
import { PullRequestModel } from '../../github/pullRequestModel';
import { RepositoriesManager } from '../../github/repositoriesManager';
import { convertRESTPullRequestToRawPullRequest } from '../../github/utils';
import { NotificationsManager } from '../../notifications/notificationsManager';
import { CreatePullRequestHelper } from '../../view/createPullRequestHelper';
import { InMemPRFileSystemProvider } from '../../view/inMemPRContentProvider';
import { PrsTreeModel } from '../../view/prsTreeModel';
import { PullRequestCommentController } from '../../view/pullRequestCommentController';
import { CategoryTreeNode } from '../../view/treeNodes/categoryNode';
import { PRNode } from '../../view/treeNodes/pullRequestNode';
import { BaseTreeNode } from '../../view/treeNodes/treeNode';
import { PullRequestBuilder } from '../builders/rest/pullRequestBuilder';
import { MockExtensionContext } from '../mocks/mockExtensionContext';
import { MockGitHubRepository } from '../mocks/mockGitHubRepository';
import { MockNotificationManager } from '../mocks/mockNotificationManager';
import { MockRepository } from '../mocks/mockRepository';
import { MockTelemetry } from '../mocks/mockTelemetry';
import { MockThemeWatcher } from '../mocks/mockThemeWatcher';

interface CommentInternals {
	_prCommentHandlers: { [key: number]: { handler: PullRequestCommentController; refCount: number } };
	_prCommentingRangeProviders: { [key: number]: { provider: vscode.CommentingRangeProvider2; refCount: number } };
}

interface ThreadInternals {
	_commentThreadCache: { [key: string]: GHPRCommentThread[] };
}

describe('Background updates of a browsed pull request', function () {
	// These tests use real editors.
	this.timeout(20_000);
	const baseLines = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`);
	const files: { [commit: string]: string[] } = {
		'base-1': baseLines,
		'head-1': [...baseLines.slice(0, 100), 'reviewed change', ...baseLines.slice(100)],
		// The push changes lines above and below the reviewed change.
		'head-2': ['pushed 1', 'pushed 2', 'pushed 3', ...baseLines.slice(0, 100), 'reviewed change', ...baseLines.slice(100, 190), 'pushed 4', ...baseLines.slice(195)],
	};
	const parent: BaseTreeNode = {
		reveal: async () => { },
		refresh: () => { },
		children: undefined,
		view: {} as vscode.TreeView<any>,
	};
	let sinon: SinonSandbox;
	let context: MockExtensionContext;
	let telemetry: MockTelemetry;
	let credentialStore: CredentialStore;
	let reposManager: RepositoriesManager;
	let githubRepository: MockGitHubRepository;
	let folderManager: FolderRepositoryManager;
	let prsTreeModel: PrsTreeModel;
	let pullRequest: PullRequestModel;
	let getRawFileChanges: SinonStub;
	let nodes: vscode.Disposable[];

	beforeEach(async function () {
		sinon = createSandbox();
		nodes = [];
		context = new MockExtensionContext();
		telemetry = new MockTelemetry();
		credentialStore = new CredentialStore(telemetry, context);
		reposManager = new RepositoriesManager(credentialStore, telemetry);
		const url = 'https://github.com/aaa/bbb';
		const remote = new GitHubRemote('origin', url, new Protocol(url), GitHubServerType.GitHubDotCom);
		githubRepository = new MockGitHubRepository(remote, credentialStore, telemetry, sinon);
		const repository = new MockRepository();
		await repository.addRemote('origin', url);
		folderManager = new FolderRepositoryManager(0, context, repository, telemetry, new GitApiImpl(reposManager), credentialStore, new CreatePullRequestHelper(), new MockThemeWatcher());
		sinon.stub(folderManager, 'createGitHubRepository').resolves(githubRepository);
		sinon.stub(folderManager, 'getPullRequestDefaults').resolves({ owner: 'aaa', repo: 'bbb', base: 'main' });
		sinon.stub(credentialStore, 'isAuthenticated').returns(true);
		reposManager.insertFolderManager(folderManager);
		await folderManager.updateRepositories();
		pullRequest = githubRepository.createOrUpdatePullRequestModel(convertRESTPullRequestToRawPullRequest(
			new PullRequestBuilder().number(1).base(base => base.sha('base-1')).head(head => head.sha('head-1')).build(), githubRepository));
		sinon.stub(pullRequest, 'initializePullRequestFileViewState').resolves();
		sinon.stub(pullRequest, 'validateDraftMode').resolves(false);
		sinon.stub(pullRequest, 'getStatusChecks').resolves([null, null]);
		sinon.stub(pullRequest, 'reviewThreadsCacheReady').get(() => true);
		sinon.stub(githubRepository, 'getFile').callsFake(async (_path, commit) => new TextEncoder().encode(files[commit].join('\n')));
		// Without a patch, the content of both sides is loaded from GitHub.
		getRawFileChanges = sinon.stub(pullRequest, 'getRawFileChangesInfo').callsFake(async () => {
			pullRequest.mergeBase = 'base-1';
			return ['a.txt', 'b.txt'].map((filename): IRawFileChange => ({
				sha: 'sha', filename, additions: 1, deletions: 0, changes: 1, status: 'modified', raw_url: '', blob_url: 'https://github.com/aaa/bbb', contents_url: '',
			}));
		});
		prsTreeModel = new PrsTreeModel(telemetry, reposManager, context);
	});

	afterEach(function () {
		nodes.forEach(node => node.dispose());
		prsTreeModel.dispose();
		for (const manager of [...reposManager.folderManagers]) {
			reposManager.removeRepo(manager.repository);
		}
		githubRepository.dispose();
		reposManager.dispose();
		credentialStore.dispose();
		context.dispose();
		sinon.restore();
	});

	function push(): void {
		const { item } = pullRequest;
		pullRequest.update({ ...item, head: { ...item.head!, sha: 'head-2' } });
	}

	function createNode(): PRNode {
		const node = new PRNode(parent, folderManager, pullRequest, false, new MockNotificationManager() as unknown as NotificationsManager, prsTreeModel);
		nodes.push(node);
		return node;
	}

	async function settle(): Promise<void> {
		for (let i = 0; i < 20; i++) {
			await new Promise(resolve => setImmediate(resolve));
		}
	}

	async function waitUntil(condition: () => boolean, message: string): Promise<void> {
		for (let i = 0; i < 200 && !condition(); i++) {
			await new Promise(resolve => setTimeout(resolve, 25));
		}
		assert.ok(condition(), message);
	}

	describe('opening diffs', function () {
		let opened: string[];
		let close: SinonStub;
		let tabs: { input: vscode.TabInputTextDiff; isPreview: boolean }[];

		beforeEach(function () {
			opened = [];
			tabs = [];
			close = sinon.stub().resolves(true);
			sinon.stub(vscode.window, 'tabGroups').get(() => ({ all: [{ tabs }], close }));
			sinon.stub(vscode.commands, 'executeCommand').callsFake(async (command: string, ...args: any[]) => {
				if (command === 'vscode.diff') {
					opened.push(fromPRUri(args[1])!.fileName);
				}
			});
		});

		function assertNoEditorsChanged(): void {
			assert.deepStrictEqual(opened, []);
			sinon.assert.notCalled(close);
		}

		function openTab(fileName: string): void {
			const uri = (isBase: boolean) => toPRUri(vscode.Uri.file(`/root/${fileName}`), pullRequest, 'base-1', 'head-1', fileName, isBase, GitChangeType.MODIFY);
			tabs.push({ input: new vscode.TabInputTextDiff(uri(true), uri(false)), isPreview: false });
		}

		it('only opens a diff when the user selects a range, not each time the files are listed', async function () {
			const node = createNode();
			await node.getChildren();
			assertNoEditorsChanged();

			pullRequest.setDiffRange({ preset: 'custom', baseSha: 'custom-base' });
			await node.getChildren();
			await settle();
			assert.deepStrictEqual(opened, ['a.txt']);

			for (let i = 0; i < 3; i++) {
				await node.getChildren();
				await settle();
			}
			assert.deepStrictEqual(opened, ['a.txt']);
		});

		it('replaces the open diffs when the user selects a range', async function () {
			const node = createNode();
			await node.getChildren();
			openTab('b.txt');
			getRawFileChanges.callsFake(async () => {
				pullRequest.mergeBase = 'custom-base';
				return [{ sha: 'sha', filename: 'b.txt', additions: 1, deletions: 0, changes: 1, status: 'modified', raw_url: '', blob_url: 'https://github.com/aaa/bbb', contents_url: '' }];
			});

			pullRequest.setDiffRange({ preset: 'custom', baseSha: 'custom-base' });
			await settle();

			sinon.assert.calledOnce(close);
			sinon.assert.calledWithExactly(close, tabs[0]);
			assert.deepStrictEqual(opened, ['b.txt']);
		});

		for (const preset of ['all', 'sinceLastReview', 'custom'] as const) {
			it(`leaves the editors alone after a push with the range ${preset}`, async function () {
				if (preset !== 'all') {
					pullRequest.setDiffRange({ preset });
				}
				const node = createNode();
				await node.getChildren();
				openTab('b.txt');

				push();
				await node.getChildren();
				await settle();

				assertNoEditorsChanged();
			});
		}

		it('leaves the editors alone when the first push after the review changes what "since last review" shows', async function () {
			pullRequest.showChangesSinceReview = true;
			const node = createNode();
			const refresh = sinon.spy(node, 'refresh');
			await node.getChildren();
			getRawFileChanges.callsFake(async () => {
				// Like the model does, which `changesSinceReview.test.ts` verifies.
				(pullRequest as unknown as { _onDidChangeChangesSinceReview: vscode.EventEmitter<{ selected: boolean }> })
					._onDidChangeChangesSinceReview.fire({ selected: false });
				return [];
			});

			push();
			await node.getChildren();
			await settle();

			sinon.assert.calledOnce(refresh);
			assertNoEditorsChanged();
		});
	});

	describe('comment threads', function () {
		it('are kept, with the reply being written, when the nodes of a category are replaced', async function () {
			sinon.stub(folderManager, 'getPullRequests').callsFake(async () => ({ items: [pullRequest], hasMorePages: false, hasUnsearchedRepositories: false }));
			await prsTreeModel.getAllPullRequests(folderManager, false);
			await githubRepository.ensureCommentsController();
			const category = new CategoryTreeNode(parent as any, folderManager, telemetry, PRType.All, new MockNotificationManager() as unknown as NotificationsManager, prsTreeModel);
			nodes.push(category);
			const [oldNode] = await category.getChildren();
			nodes.push(oldNode);
			const comments = githubRepository.commentsHandler as unknown as CommentInternals;
			const { handler } = comments._prCommentHandlers[1];
			assert.strictEqual(comments._prCommentingRangeProviders[1].provider, oldNode);
			const dispose = sinon.stub();
			(handler as unknown as ThreadInternals)._commentThreadCache['a.txt-modified'] = [{ dispose } as unknown as GHPRCommentThread];

			for (let i = 0; i < 3; i++) {
				prsTreeModel.forceClearCache(true);
				const [newNode] = await category.getChildren();
				nodes.push(newNode);
				assert.notStrictEqual(newNode, oldNode);
				assert.strictEqual(comments._prCommentHandlers[1].handler, handler);
				assert.strictEqual(comments._prCommentHandlers[1].refCount, 1, 'the old node released the comments');
				assert.strictEqual(comments._prCommentingRangeProviders[1].provider, newNode);
				assert.strictEqual(comments._prCommentingRangeProviders[1].refCount, 1);
			}
			sinon.assert.notCalled(dispose);

			nodes.pop()!.dispose();
			sinon.assert.calledOnce(dispose);
			assert.strictEqual(comments._prCommentHandlers[1], undefined);
		});
	});

	describe('open documents', function () {
		const scheme = 'pr-background-updates';
		let provider: InMemPRFileSystemProvider;
		let registrations: vscode.Disposable[];

		beforeEach(async function () {
			await vscode.commands.executeCommand('workbench.action.closeAllEditors');
			// The extension that hosts the tests already provides the documents of the real scheme.
			sinon.stub(Schemes, 'Pr').value(scheme);
			provider = new InMemPRFileSystemProvider(reposManager, new GitApiImpl(reposManager), credentialStore);
			registrations = [
				vscode.workspace.registerFileSystemProvider(scheme, provider, { isReadonly: true }),
				reposManager.onDidChangeAnyPullRequests(changes => provider.updateDocuments(changes)),
				vscode.workspace.onDidChangeTextDocument(e => provider.keepEditorPositions(e)),
			];
			const [change] = await PullRequestModel.getChangeModels(folderManager, pullRequest);
			sinon.stub(folderManager, 'resolvePullRequest').resolves(pullRequest);
			sinon.stub(credentialStore, 'isAnyAuthenticated').returns(true);
			sinon.stub(provider as unknown as { waitForRepos(): Promise<void> }, 'waitForRepos').resolves();
			await vscode.commands.executeCommand('vscode.diff', change.parentFilePath, change.filePath, 'a.txt (Pull Request)', { preview: false, viewColumn: vscode.ViewColumn.One });
		});

		afterEach(async function () {
			await vscode.commands.executeCommand('workbench.action.closeAllEditors');
			registrations.forEach(registration => registration.dispose());
		});

		function describeTabs() {
			return vscode.window.tabGroups.all.map(group => ({
				active: group.isActive,
				tabs: group.tabs.map(tab => [tab.label, tab.isActive, tab.isPreview, tab.input instanceof vscode.TabInputTextDiff ? tab.input.modified.toString() : undefined]),
			}));
		}

		const topLine = (editor: vscode.TextEditor) => editor.document.lineAt(editor.visibleRanges[0].start.line).text;

		it('show a push in place, keeping the tab, focus, cursor and scroll position', async function () {
			const editor = vscode.window.activeTextEditor!;
			assert.strictEqual(editor.document.getText(), files['head-1'].join('\n'));
			editor.selection = new vscode.Selection(100, 3, 100, 8);
			editor.revealRange(new vscode.Range(90, 0, 90, 0), vscode.TextEditorRevealType.AtTop);
			// Sticky scroll keeps five lines visible above the revealed line.
			await waitUntil(() => editor.visibleRanges[0].start.line === 85, 'the editor scrolls');
			const scrolledTo = topLine(editor);
			const tabsBefore = describeTabs();

			push();
			await waitUntil(() => editor.document.lineAt(0).text === 'pushed 1', 'the open document shows the push');
			await settle();

			assert.strictEqual(editor.document.getText(), files['head-2'].join('\n'));
			assert.strictEqual(vscode.window.activeTextEditor, editor);
			assert.deepStrictEqual(describeTabs(), tabsBefore);
			assert.strictEqual(editor.document.isDirty, false);
			await waitUntil(() => editor.selection.active.line === 103, 'the cursor stays on the same text');
			assert.strictEqual(editor.document.getText(editor.selection), 'iewed');
			await waitUntil(() => topLine(editor) === scrolledTo, `the scroll position stays on the same text: ${scrolledTo}, ${topLine(editor)}`);
		});

		it('show a push without taking the focus from another editor', async function () {
			const pullRequestDocument = vscode.window.activeTextEditor!.document;
			const notes = await vscode.workspace.openTextDocument({ content: 'notes' });
			const other = await vscode.window.showTextDocument(notes, vscode.ViewColumn.Two);
			const tabsBefore = describeTabs();

			push();
			await waitUntil(() => pullRequestDocument.lineAt(0).text === 'pushed 1', 'the open document shows the push');
			await settle();

			assert.strictEqual(vscode.window.activeTextEditor, other);
			assert.deepStrictEqual(describeTabs(), tabsBefore);
			await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
		});

		it('move their comment threads with the push instead of creating them again', async function () {
			const document = vscode.window.activeTextEditor!.document;
			const reviewThread = (line: number): IReviewThread => ({
				id: 'thread', isResolved: false, viewerCanResolve: true, viewerCanUnresolve: false, path: 'a.txt', diffSide: DiffSide.RIGHT,
				startLine: line, endLine: line, originalStartLine: 101, originalEndLine: 101, isOutdated: false, comments: [], subjectType: SubjectType.LINE,
			});
			sinon.stub(pullRequest, 'reviewThreadsCache').get(() => []);
			const loadThreads = sinon.stub(pullRequest, 'initializeReviewThreadCache').resolves([reviewThread(104)]);
			const commentController = vscode.comments.createCommentController('background-updates', 'Test');
			registrations.push(commentController);
			const controller = new PullRequestCommentController(pullRequest, folderManager, commentController, telemetry);
			registrations.push(controller);
			await settle();
			const dispose = sinon.stub();
			const thread = { gitHubThreadId: 'thread', uri: document.uri, range: new vscode.Range(100, 0, 100, 15), dispose } as unknown as GHPRCommentThread;
			(controller as unknown as ThreadInternals)._commentThreadCache['a.txt-modified'] = [thread];

			push();
			await waitUntil(() => thread.range?.start.line === 103, 'the thread moves');

			assert.strictEqual(document.lineAt(thread.range!.start.line).text, 'reviewed change');
			assert.deepStrictEqual((controller as unknown as ThreadInternals)._commentThreadCache['a.txt-modified'], [thread]);
			sinon.assert.notCalled(dispose);
			sinon.assert.calledOnce(loadThreads);
		});

		it('are not loaded again for changes that do not affect their content', async function () {
			getRawFileChanges.resetHistory();

			pullRequest.update({ ...pullRequest.item, title: 'New title' });
			await settle();

			sinon.assert.notCalled(getRawFileChanges);
		});
	});

	it('loads the file changes once for all views that show a push', async function () {
		await pullRequest.getFileChangesInfo();
		getRawFileChanges.resetHistory();
		push();

		const [first, second] = await Promise.all([pullRequest.getFileChangesInfo(), PullRequestModel.getChangeModels(folderManager, pullRequest)]);

		assert.strictEqual(first.length, second.length);
		sinon.assert.calledOnce(getRawFileChanges);
		assert.strictEqual(fromPRUri(second[0].filePath)!.headCommit, 'head-2');
	});
});
