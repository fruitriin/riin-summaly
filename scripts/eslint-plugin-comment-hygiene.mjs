const DIRECTIVE_RE = /^\s*(?:eslint(?:-disable(?:-next-line|-line)?|-enable|-env)?\b|@ts-(?:check|expect-error|ignore|nocheck)\b)/;
const DOC_PATH_LINK_RE = /(?:docs\/(?:plans|knowhow)|\.claude\/Progresses)\/[^\s`'")\]}>]+/g;
const URL_RE = /https?:\/\/\S+/g;
const PHASE_REF_RE = /\bphase(\d+(?:\.\d+)?)\b/gi;
const JSDOC_TAG_RE = /^@(?:param|returns?|example|deprecated|see|throws|internal|type|template|typedef|property)\b/;
const CODE_FENCE_RE = /^```/;

const WORKLOG_PATTERNS = [
	/(?<![A-Za-z0-9-])(?:W|S|C|M|H|L)-\d{1,2}(?![A-Za-z0-9-])/,
	/\bPR\s*#\d+/i,
	/\breview\s+feedback\b/i,
	/\bfollowup\s*#\d+/i,
	/(?:code[- ]?review|security\s+review|レビュー)(?:指摘|対応|フィードバック|\s+[A-Z]-\d+)/i,
	/\bStep\s+\d+[a-z]?\s*(?:前半|後半|で(?:追加|修正|導入|変更|削除|配備|同梱|実装|統合|対応|移行|廃止|新設|撤廃|defer)|の(?:設計修正|判断|対応)|完了|時点)/i,
	/\bphase\d+(?:\.\d+)?(?:\s+Step\s+\d+[a-z]?)?\s*(?:で(?:追加|修正|導入|変更|削除|新設|廃止|撤廃|移行|対応|実装|統合|組み込み|解決|切り出し|強化)|の(?:追加|修正|導入|変更|削除|変更点)|変更(?:\*\*)?\s*[:：])/i,
];

const HISTORY_NARRATIVE_PATTERNS = [
	/以前は[^\n。]{0,200}?(?:だが|だったが|していた|だった|ため)/,
	/旧(?:仕様|実装|設計|方式|コード|挙動|カスケード|フラグ)\s*[:：→]?/,
	/廃止済/,
	/(?:から|→)\s*新(?:仕様|実装|方式)/,
	/\bphase\d+(?:\.\d+)?\s*以降(?:は)?(?:不要|廃止|未使用|撤廃)/i,
	/\bphase\d+(?:\.\d+)?(?:\s+Step\s+\d+[a-z]?)?\s*変更(?:\*\*)?\s*[:：]/i,
];

function isDirectiveComment(comment) {
	return DIRECTIVE_RE.test(comment.value);
}

function stripDocPathLinks(text) {
	return text.replace(DOC_PATH_LINK_RE, '');
}

/**
 * ソース内の全コメントを「ブロック単位」にまとめる。
 * - `/* ... *\/` / `/** ... *\/` は単独ブロック（JSDoc は `kind: 'jsdoc'`）
 * - 同じ行の直前にコードトークンがある行末 `// ...` は単独グループとし、次行の `//` ブロックとは結合しない
 * - 連続行の `// ...` は間にコードトークンを挟まない（空白・改行のみ）ときだけ 1 ブロックへ結合する
 */
function groupComments(sourceCode) {
	const comments = sourceCode.getAllComments();
	const groups = [];
	let currentLineGroup = null;

	const flushLineGroup = () => {
		if (currentLineGroup != null) {
			groups.push(currentLineGroup);
			currentLineGroup = null;
		}
	};

	for (const comment of comments) {
		if (isDirectiveComment(comment)) {
			flushLineGroup();
			continue;
		}

		if (comment.type === 'Line') {
			const tokenBefore = sourceCode.getTokenBefore(comment, { includeComments: false });
			const isTrailingInline =
				tokenBefore != null && tokenBefore.loc.end.line === comment.loc.start.line;
			if (isTrailingInline) {
				flushLineGroup();
				groups.push({
					kind: 'line',
					comments: [comment],
					text: comment.value,
					loc: { start: comment.loc.start, end: comment.loc.end },
				});
				continue;
			}
			if (currentLineGroup != null) {
				const prev = currentLineGroup.comments[currentLineGroup.comments.length - 1];
				const isNextLine = comment.loc.start.line === prev.loc.end.line + 1;
				const between = sourceCode.text.slice(prev.range[1], comment.range[0]);
				if (isNextLine && /^\s*$/.test(between)) {
					currentLineGroup.comments.push(comment);
					currentLineGroup.text += `\n${comment.value}`;
					currentLineGroup.loc = {
						start: currentLineGroup.loc.start,
						end: comment.loc.end,
					};
					continue;
				}
			}
			flushLineGroup();
			currentLineGroup = {
				kind: 'line',
				comments: [comment],
				text: comment.value,
				loc: { start: comment.loc.start, end: comment.loc.end },
			};
			continue;
		}

		flushLineGroup();
		const isJsdoc = comment.value.startsWith('*') && !comment.value.startsWith('**');
		groups.push({
			kind: isJsdoc ? 'jsdoc' : 'block',
			comments: [comment],
			text: comment.value,
			loc: comment.loc,
		});
	}

	flushLineGroup();
	return groups;
}

function countCommentBodyLines(group) {
	if (group.kind === 'line') {
		return group.comments.length;
	}

	const rawLines = group.text.split(/\r?\n/);
	if (group.kind === 'block') {
		let start = 0;
		let end = rawLines.length;
		while (start < end && rawLines[start].trim() === '') start++;
		while (end > start && rawLines[end - 1].trim() === '') end--;
		return Math.max(0, end - start);
	}

	// JSDoc: 先頭の `*` を落とし、コードフェンスと主要タグ行を本文行数から除外する
	let count = 0;
	let inFence = false;
	for (let i = 0; i < rawLines.length; i++) {
		const stripped = rawLines[i].replace(/^\s*\*?\s?/, '').trim();
		if (CODE_FENCE_RE.test(stripped)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;
		if (stripped === '' && (i === 0 || i === rawLines.length - 1)) continue;
		if (JSDOC_TAG_RE.test(stripped)) continue;
		count++;
	}
	return count;
}

const noWorklogMarkersRule = {
	meta: {
		type: 'suggestion',
		docs: {
			description: 'Disallow worklog and review markers in code comments',
		},
		schema: [],
		messages: {
			worklog: '作業履歴・レビュー番号マーカー ("{{match}}") はコードに残さず、現行の理由 (WHY) のみ記述してください（経緯は docs/plans/ と git log へ）。',
		},
	},
	create(context) {
		const sourceCode = context.sourceCode ?? context.getSourceCode();
		return {
			Program() {
				for (const group of groupComments(sourceCode)) {
					const cleaned = stripDocPathLinks(group.text);
					for (const pattern of WORKLOG_PATTERNS) {
						const match = pattern.exec(cleaned);
						if (match != null) {
							context.report({
								loc: group.loc,
								messageId: 'worklog',
								data: { match: match[0].trim() },
							});
							break;
						}
					}
				}
			},
		};
	},
};

const noHistoryNarrativeRule = {
	meta: {
		type: 'suggestion',
		docs: {
			description: 'Disallow history comparison and deprecation narratives in code comments',
		},
		schema: [],
		messages: {
			history: '過去仕様との比較や廃止経緯 ("{{match}}") は DEPRECATED.md（または docs/plans/）へ移し、コードには現行仕様・不変条件のみ記述してください。',
		},
	},
	create(context) {
		const sourceCode = context.sourceCode ?? context.getSourceCode();
		return {
			Program() {
				for (const group of groupComments(sourceCode)) {
					const cleaned = stripDocPathLinks(group.text);
					for (const pattern of HISTORY_NARRATIVE_PATTERNS) {
						const match = pattern.exec(cleaned);
						if (match != null) {
							context.report({
								loc: group.loc,
								messageId: 'history',
								data: { match: match[0].trim() },
							});
							break;
						}
					}
				}
			},
		};
	},
};

const noMultiplePhaseRefsRule = {
	meta: {
		type: 'suggestion',
		docs: {
			description: 'Disallow multiple distinct phase references in a single comment block',
		},
		schema: [],
		messages: {
			multiple: '単一コメントブロックに複数の phase 参照 ({{refs}}) があります。変遷は docs/plans/ または DEPRECATED.md に集約し、索引は最新 1 件までにしてください。',
		},
	},
	create(context) {
		const sourceCode = context.sourceCode ?? context.getSourceCode();
		return {
			Program() {
				for (const group of groupComments(sourceCode)) {
					const cleaned = stripDocPathLinks(group.text).replace(URL_RE, '');
					const refs = new Set();
					PHASE_REF_RE.lastIndex = 0;
					let match = PHASE_REF_RE.exec(cleaned);
					while (match != null) {
						refs.add(`phase${match[1]}`);
						match = PHASE_REF_RE.exec(cleaned);
					}
					if (refs.size >= 2) {
						context.report({
							loc: group.loc,
							messageId: 'multiple',
							data: { refs: [...refs].join(', ') },
						});
					}
				}
			},
		};
	},
};

const maxBlockLinesRule = {
	meta: {
		type: 'suggestion',
		docs: {
			description: 'Limit consecutive comment block length to encourage moving mini-ADRs to docs/knowhow/',
		},
		schema: [
			{
				type: 'object',
				properties: {
					maxLines: { type: 'integer', minimum: 1 },
					maxJsdocLines: { type: 'integer', minimum: 1 },
				},
				additionalProperties: false,
			},
		],
		messages: {
			tooLong: 'コメントブロックが長すぎます ({{lines}} 行 > 上限 {{max}} 行)。設計背景は docs/knowhow/ に切り出し、コードには結論・不変条件・参照リンク（1〜3 行）のみ残してください。',
		},
	},
	create(context) {
		const option = context.options[0] ?? {};
		const maxLines = option.maxLines ?? 15;
		const maxJsdocLines = option.maxJsdocLines ?? 20;
		const sourceCode = context.sourceCode ?? context.getSourceCode();
		return {
			Program() {
				for (const group of groupComments(sourceCode)) {
					const lines = countCommentBodyLines(group);
					const limit = group.kind === 'jsdoc' ? maxJsdocLines : maxLines;
					if (lines > limit) {
						context.report({
							loc: group.loc,
							messageId: 'tooLong',
							data: { lines: String(lines), max: String(limit) },
						});
					}
				}
			},
		};
	},
};

export const commentHygienePlugin = {
	meta: {
		name: 'eslint-plugin-comment-hygiene',
	},
	rules: {
		'no-worklog-markers': noWorklogMarkersRule,
		'no-history-narrative': noHistoryNarrativeRule,
		'no-multiple-phase-refs': noMultiplePhaseRefsRule,
		'max-block-lines': maxBlockLinesRule,
	},
};
