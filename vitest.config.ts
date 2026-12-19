import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { configDefaults, defineConfig } from 'vitest/config';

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
	resolve: {
		alias: {
			'@': fileURLToPath(new URL('./src', import.meta.url)),
		},
	},
	test: {
		// 作業用の git worktree（worktrees/ 配下）のテストを拾うと、ポート 3060 の取り合いで失敗する
		exclude: [...configDefaults.exclude, 'worktrees/**'],
	},
	define: {
		_VERSION_: JSON.stringify(JSON.parse(readFileSync('./package.json', 'utf-8')).version),
		_GIT_COMMIT_: JSON.stringify(git.commit),
		_GIT_MESSAGE_: JSON.stringify(git.message),
	},
});
