import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { defineConfig } from 'tsdown';

/**
 * git 情報をビルド時に取得する。`.git` が無い環境（npm install 経由でインストールされたソース等）では
 * 'unknown' フォールバックで build を止めない。
 */
function getGitInfo(): { commit: string; message: string } {
	try {
		const out = execFileSync('git', ['log', '-1', '--pretty=%h%n%s'], { encoding: 'utf-8' }).trim();
		const [commit, message] = out.split('\n');
		return { commit: commit || 'unknown', message: message || 'unknown' };
	} catch {
		return { commit: 'unknown', message: 'unknown' };
	}
}

const git = getGitInfo();

export default defineConfig({
	entry: './src/index.ts',
	outExtensions: (_) => ({ js: '.js', dts: '.d.ts' }),
	tsconfig: true,
	dts: true,
	deps: {
		skipNodeModulesBundle: true,
	},
	outDir: './built',
	define: {
		_VERSION_: JSON.stringify(JSON.parse(readFileSync('./package.json', 'utf-8')).version),
		_GIT_COMMIT_: JSON.stringify(git.commit),
		_GIT_MESSAGE_: JSON.stringify(git.message),
	},
});
