import { describe, expect, test } from 'vitest';
import { plugins } from '@/plugins/index.js';

describe('組み込みプラグインの browserRenderOnFetchError', () => {
	// 宣言するとプラグインの結果ではなく汎用の結果が返りうるので、NSFW の制御を持つプラグインなどに
	// 誤って付けないよう、宣言しているプラグインを固定する (採用の基準は docs/Plugins.md)
	test('宣言しているのは Step 1 の実測で救えたプラグインだけ', () => {
		const declared = plugins
			.filter(p => p.browserRenderOnFetchError === true)
			.map(p => p.name)
			.sort();
		expect(declared).toEqual(['nitori', 'yodobashi']);
	});
});
