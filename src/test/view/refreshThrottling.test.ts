/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import { NetworkStatus, QueryOptions } from 'apollo-boost';
import { createSandbox, SinonFakeTimers, SinonSandbox } from 'sinon';
import * as vscode from 'vscode';
import { GitApiImpl } from '../../api/api1';
import { GitHubServerType } from '../../common/authentication';
import { Protocol } from '../../common/protocol';
import { GitHubRemote } from '../../common/remote';
import { AUTO_REFRESH_QUERIES } from '../../common/settingKeys';
import { CredentialStore } from '../../github/credentials';
import { FolderRepositoryManager } from '../../github/folderRepositoryManager';
import { PRType } from '../../github/interface';
import { PullRequestModel } from '../../github/pullRequestModel';
import { RepositoriesManager } from '../../github/repositoriesManager';
import { convertRESTPullRequestToRawPullRequest } from '../../github/utils';
import { NotificationsManager } from '../../notifications/notificationsManager';
import { CreatePullRequestHelper } from '../../view/createPullRequestHelper';
import { PullRequestsTreeDataProvider } from '../../view/prsTreeDataProvider';
import { PrsTreeModel } from '../../view/prsTreeModel';
import { CategoryTreeNode } from '../../view/treeNodes/categoryNode';
import { PullRequestBuilder } from '../builders/rest/pullRequestBuilder';
import { MockCommandRegistry } from '../mocks/mockCommandRegistry';
import { MockExtensionContext } from '../mocks/mockExtensionContext';
import { MockGitHubRepository } from '../mocks/mockGitHubRepository';
import { MockNotificationManager } from '../mocks/mockNotificationManager';
import { MockRepository } from '../mocks/mockRepository';
import { MockTelemetry } from '../mocks/mockTelemetry';
import { MockThemeWatcher } from '../mocks/mockThemeWatcher';
import { mockTreeViewWorkbench } from '../mocks/mockTreeViewWorkbench';

/** Two expanded queries that both list the same three pull requests, in a repository where there is activity all the time. */
describe('Refreshing the Pull Requests view', function () {
	const seconds = (count: number) => count * 1000;
	const allPullRequests = [1, 2, 3];
	let sinon: SinonSandbox;
	let clock: SinonFakeTimers;
	let context: MockExtensionContext;
	let credentialStore: CredentialStore;
	let reposManager: RepositoriesManager;
	let githubRepository: MockGitHubRepository;
	let prsTreeModel: PrsTreeModel;
	let provider: PullRequestsTreeDataProvider;
	let categories: CategoryTreeNode[];
	let pullRequests: PullRequestModel[];
	let windowStateChanged: vscode.EventEmitter<vscode.WindowState>;
	let autoRefreshSeconds: number;
	/** The numbers of the pull requests whose checks were requested with a `GetChecks` GraphQL query. */
	let checksQueries: number[];
	let listQueries: PRType[];
	let respondToLists: Promise<void>;

	beforeEach(function () {
		sinon = createSandbox();
		autoRefreshSeconds = 0;
		checksQueries = [];
		listQueries = [];
		respondToLists = Promise.resolve();
		MockCommandRegistry.install(sinon);
		mockTreeViewWorkbench(sinon);
		clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
		context = new MockExtensionContext();
		const telemetry = new MockTelemetry();
		windowStateChanged = new vscode.EventEmitter();
		context.subscriptions.push(windowStateChanged);
		sinon.stub(vscode.window, 'state').get(() => ({ focused: true, active: true }));
		sinon.stub(vscode.window, 'onDidChangeWindowState').callsFake(windowStateChanged.event);
		sinon.stub(vscode.workspace, 'getConfiguration').returns({
			get: (key: string, fallback?: unknown) => key === AUTO_REFRESH_QUERIES ? autoRefreshSeconds : fallback,
			has: () => false,
			inspect: () => undefined,
			update: async () => { },
		} as vscode.WorkspaceConfiguration);

		credentialStore = new CredentialStore(telemetry, context);
		reposManager = new RepositoriesManager(credentialStore, telemetry);
		const url = 'https://github.com/aaa/bbb';
		const remote = new GitHubRemote('origin', url, new Protocol(url), GitHubServerType.GitHubDotCom);
		githubRepository = new MockGitHubRepository(remote, credentialStore, telemetry, sinon);
		sinon.stub(githubRepository, 'query').callsFake(async (options: QueryOptions) => {
			const definition = options.query.definitions[0] as { name: { value: string } };
			assert.strictEqual(definition.name.value, 'GetChecks');
			checksQueries.push(options.variables!.number);
			return {
				data: { repository: { pullRequest: { url, latestReviews: { nodes: [] }, reviewsRequestingChanges: { nodes: [] }, baseRef: null, commits: { nodes: [{ commit: { statusCheckRollup: null } }] } } } },
				loading: false, stale: false, networkStatus: NetworkStatus.ready,
			};
		});
		const folderManager = new FolderRepositoryManager(0, context, new MockRepository(), telemetry, new GitApiImpl(reposManager), credentialStore, new CreatePullRequestHelper(), new MockThemeWatcher());
		sinon.stub(folderManager, 'gitHubRepositories').get(() => [githubRepository]);
		sinon.stub(folderManager, 'getPullRequestDefaults').resolves({ owner: 'aaa', repo: 'bbb', base: 'main' });
		reposManager.insertFolderManager(folderManager);
		pullRequests = allPullRequests.map(number => githubRepository.createOrUpdatePullRequestModel(
			convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(number).build(), githubRepository)));
		sinon.stub(folderManager, 'getPullRequests').callsFake(async type => {
			listQueries.push(type);
			await respondToLists;
			return { items: [...pullRequests], hasMorePages: false, hasUnsearchedRepositories: false };
		});
		let activity = 0;
		sinon.stub(githubRepository, 'getLatestPullRequestActivity').callsFake(async () => `1@${++activity}`);

		prsTreeModel = new PrsTreeModel(telemetry, reposManager, context);
		const notifications = new MockNotificationManager() as unknown as NotificationsManager;
		const createCategories = () => categories = [
			new CategoryTreeNode(provider, folderManager, telemetry, PRType.All, notifications, prsTreeModel),
			new CategoryTreeNode(provider, folderManager, telemetry, PRType.Query, notifications, prsTreeModel, 'Mine', 'repo:aaa/bbb is:open author:me'),
		];
		openView = async () => {
			provider = new PullRequestsTreeDataProvider(prsTreeModel, telemetry, context, reposManager);
			(provider as unknown as { _children: CategoryTreeNode[] })._children = createCategories();
			// Like VS Code, read the nodes that changed again when they are expanded.
			context.subscriptions.push(provider.onDidChangeTreeData(changed => {
				for (const node of Array.isArray(changed) ? changed : []) {
					if (node instanceof CategoryTreeNode) {
						void node.getChildren();
					}
				}
			}));
			await Promise.all(categories.map(category => category.getChildren()));
			await settle();
			assert.deepStrictEqual(listQueries, [PRType.All, PRType.Query]);
			resetQueries();
		};
	});

	let openView: () => Promise<void>;

	afterEach(function () {
		provider.dispose();
		categories.forEach(category => category.dispose());
		prsTreeModel.dispose();
		githubRepository.dispose();
		for (const manager of [...reposManager.folderManagers]) {
			reposManager.removeRepo(manager.repository);
		}
		reposManager.dispose();
		credentialStore.dispose();
		context.dispose();
		sinon.restore();
	});

	async function settle(): Promise<void> {
		for (let i = 0; i < 20; i++) {
			await new Promise(resolve => setImmediate(resolve));
		}
	}

	function resetQueries(): void {
		checksQueries.length = 0;
		listQueries.length = 0;
	}

	async function pass(milliseconds: number): Promise<void> {
		clock.tick(milliseconds);
		await settle();
	}

	async function switchToWindow(): Promise<void> {
		windowStateChanged.fire({ focused: false, active: false });
		windowStateChanged.fire({ focused: true, active: true });
		await settle();
	}

	it('fetches once while the user rapidly switches windows', async function () {
		await openView();
		await pass(seconds(60));

		for (let i = 0; i < 10; i++) {
			await switchToWindow();
			await pass(seconds(1));
		}

		assert.deepStrictEqual(listQueries, [PRType.All, PRType.Query]);
		assert.deepStrictEqual(checksQueries, allPullRequests, 'the checks of a pull request in both queries are requested once');

		await pass(seconds(20));
		await switchToWindow();
		assert.strictEqual(listQueries.length, 4, 'returning to the window after the cooldown refreshes again');
	});

	it('does not refresh when gaining focus while a fetch is running', async function () {
		await openView();
		await pass(seconds(60));
		let respond!: () => void;
		respondToLists = new Promise(resolve => respond = resolve);
		await switchToWindow();
		assert.deepStrictEqual(listQueries, [PRType.All, PRType.Query]);

		await pass(seconds(60));
		await switchToWindow();
		respond();
		await settle();

		assert.deepStrictEqual(listQueries, [PRType.All, PRType.Query]);
		assert.deepStrictEqual(checksQueries, allPullRequests);
	});

	it('does not refresh when gaining focus right after an automatic refresh, or automatically right after gaining focus', async function () {
		autoRefreshSeconds = 60;
		await openView();
		await pass(seconds(60));
		assert.strictEqual(listQueries.length, 2);
		assert.deepStrictEqual(checksQueries, allPullRequests);

		await pass(seconds(5));
		await switchToWindow();
		assert.strictEqual(listQueries.length, 2, 'the automatic refresh was 5 seconds ago');

		await pass(seconds(50));
		await switchToWindow();
		assert.strictEqual(listQueries.length, 4, 'the automatic refresh was 55 seconds ago');

		await pass(seconds(5));
		assert.strictEqual(listQueries.length, 4, 'the refresh on focus was 5 seconds ago');
		await pass(seconds(54));
		assert.strictEqual(listQueries.length, 4);
		await pass(seconds(1));
		assert.strictEqual(listQueries.length, 6, 'the refresh on focus was 60 seconds ago');
	});

	it('bounds the queries of focus switches and automatic refreshes together', async function () {
		autoRefreshSeconds = 60;
		await openView();

		// Switch windows every 5 seconds for 5 minutes.
		for (let i = 0; i < 60; i++) {
			await pass(seconds(5));
			await switchToWindow();
		}

		console.log(`      5 minutes: ${listQueries.length} list queries, ${checksQueries.length} GetChecks queries`);
		assert.ok(listQueries.length <= 2 * 10, `${listQueries.length} list queries`);
		assert.ok(checksQueries.length <= 3 * 10, `${checksQueries.length} GetChecks queries`);
	});

	it('shares the checks that the overview just requested, except when the user refreshes', async function () {
		await openView();
		await pass(seconds(60));
		await pullRequests[1].getStatusChecks();
		resetQueries();

		await switchToWindow();
		assert.deepStrictEqual(checksQueries, [1, 3]);

		resetQueries();
		await pass(seconds(1));
		prsTreeModel.forceClearCache();
		await settle();
		assert.deepStrictEqual(checksQueries, allPullRequests);
	});

	it('requests the checks again after a push', async function () {
		await openView();
		await pass(seconds(60));
		await pullRequests[1].getStatusChecks();
		const { item } = pullRequests[1];
		pullRequests[1].update({ ...item, head: { ...item.head!, sha: 'pushed-sha' } });
		await settle();
		resetQueries();

		await switchToWindow();

		assert.deepStrictEqual(checksQueries, allPullRequests);
	});
});
