export function nullOrEmpty(val: string | null | undefined): boolean {
	return val == null || val.trim() === '';
}
