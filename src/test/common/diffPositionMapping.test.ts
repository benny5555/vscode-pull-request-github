/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import { mapLineToNewText } from '../../common/diffPositionMapping';

describe('mapLineToNewText', function () {
	const oldLines = ['a', '}', 'b', '}', 'c', '}', 'd', '}'];

	it('keeps lines before the first change and moves lines after the last change', function () {
		const newLines = ['a', '}', 'b', 'new', 'new', '}', 'c', '}', 'd', '}'];

		assert.deepStrictEqual(oldLines.map((_, line) => mapLineToNewText(line, oldLines, newLines)), [0, 1, 2, 5, 6, 7, 8, 9]);
	});

	it('follows the text between changes, also of lines that are repeated', function () {
		const newLines = ['new', 'a', '}', 'b', '}', 'c', '}', 'd', 'new', '}'];

		assert.deepStrictEqual([2, 3, 4, 5].map(line => mapLineToNewText(line, oldLines, newLines)), [3, 4, 5, 6]);
	});

	it('stays next to the same text when the line is gone', function () {
		assert.strictEqual(mapLineToNewText(4, oldLines, ['new', 'a', '}', 'b', '}', 'x', '}', 'd', 'y']), 5);
	});

	it('keeps the line number when nothing is left of the text', function () {
		assert.strictEqual(mapLineToNewText(4, oldLines, ['x', 'y', 'z']), 4);
	});
});
