/** Fit a border-box textarea to its content until the returned cleanup is called. */
export function fitTextarea(field: HTMLTextAreaElement): () => void {
	const style = getComputedStyle(field);
	const resize = () => {
		if (!field.scrollHeight) return;

		// Temporarily shrinking the field can move a scrolled conversation.
		const positions = new Map<HTMLElement, number>();
		for (let parent = field.parentElement; parent; parent = parent.parentElement) {
			if (parent.scrollTop) positions.set(parent, parent.scrollTop);
		}

		field.style.height = '';
		field.style.overflow = 'hidden';
		const height = field.scrollHeight + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
		const limit = style.maxHeight === 'none' ? Infinity : parseFloat(style.maxHeight);
		if (height > limit) field.style.overflowY = 'scroll';
		field.style.height = `${Math.min(height, limit)}px`;

		for (const [parent, top] of positions) {
			if (parent.scrollTop !== top) parent.scrollTo({ top, behavior: 'instant' });
		}
	};

	field.style.overflowWrap = 'break-word';
	field.addEventListener('input', resize);
	window.addEventListener('resize', resize);
	resize();
	return () => {
		field.removeEventListener('input', resize);
		window.removeEventListener('resize', resize);
	};
}
