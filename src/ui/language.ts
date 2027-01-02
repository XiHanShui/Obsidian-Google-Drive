import * as obsidian from 'obsidian';
import { requireApiVersion, getLanguage } from 'obsidian';

export function usesChinese() {
	if (!('requireApiVersion' in obsidian)) return false;
	if (requireApiVersion('1.8.7')) return /^zh(?:-CN|-Hans)?$/i.test(getLanguage());
	return false;
}

export function tr(en: string, zh: string) {
	return usesChinese() ? zh : en;
}
