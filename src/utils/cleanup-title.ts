const REGEXP_SPECIAL_CHARS = /[.*+?^${}()|[\]\\]/g;

function escapeRegExp(str: string): string {
	return str.replace(REGEXP_SPECIAL_CHARS, '\\$&');
}

export function cleanupTitle(title: string, siteName?: string | null): string {
	const trimmedTitle = title.trim();

	if (siteName) {
		const trimmedSiteName = siteName.trim();
		if (trimmedSiteName.length > 0) {
			const pattern = new RegExp(`^(.+?)\\s?[\\-\\|:・]\\s?${escapeRegExp(trimmedSiteName)}$`);
			const match = pattern.exec(trimmedTitle);
			if (match?.[1]) {
				return match[1];
			}
		}
	}

	return trimmedTitle;
}
