/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

/** Gaining focus does not refresh what was already refreshed this recently, and background refreshes share checks this old. */
export const REFRESH_COOLDOWN_MS = 30_000;

/**
 * Calls the listener when the window gains focus. The window state also changes when the user becomes active or
 * inactive in a window that keeps its focus, which is not reported.
 */
export function onDidFocusWindow(listener: () => void): vscode.Disposable {
	let focused = vscode.window.state.focused;
	return vscode.window.onDidChangeWindowState(state => {
		const gainedFocus = state.focused && !focused;
		focused = state.focused;
		if (gainedFocus) {
			listener();
		}
	});
}
