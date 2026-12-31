import { getLanguage, requireApiVersion } from 'obsidian';

export function usesChinese() {
	if (requireApiVersion('1.8.7')) return /^zh(?:-CN|-Hans)?$/i.test(getLanguage());
	return false;
}
