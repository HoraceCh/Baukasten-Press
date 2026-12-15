import { createBrowserCanvasImageRotator } from '../../application/media-pipeline';
import type { ImageRotatorPort } from '../../application/ports';

export function createObsidianCanvasImageRotator(): ImageRotatorPort {
	return createBrowserCanvasImageRotator(() => createEl('canvas'));
}
