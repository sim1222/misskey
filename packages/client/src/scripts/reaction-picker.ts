import { defineAsyncComponent, Ref, ref } from 'vue';
import { popup } from '@/os';

class ReactionPicker {
	private src: Ref<HTMLElement | null> = ref(null);
	private manualShowing = ref(false);
	private onChosen?: (result: { reaction: string; withRenote: boolean }) => void;
	private onClosed?: () => void;
	private initialized = false;

	constructor() {
		// nop
	}

	// Mounts the picker on first use; it then stays mounted, hidden while not shown.
	private async init() {
		if (this.initialized) return;
		this.initialized = true;
		await popup(defineAsyncComponent(() => import('@/components/MkEmojiPickerDialog.vue')), {
			src: this.src,
			asReactionPicker: true,
			manualShowing: this.manualShowing
		}, {
			done: (results: { reaction: string; withRenote: boolean } | string) => {
				if (typeof results === "string") return;
				this.onChosen?.({ reaction: results.reaction, withRenote: results.withRenote });
			},
			close: () => {
				this.manualShowing.value = false;
			},
			closed: () => {
				this.src.value = null;
				this.onClosed?.();
			}
		});
	}

	public show(src: HTMLElement, onChosen: ReactionPicker['onChosen'], onClosed: ReactionPicker['onClosed']) {
		this.src.value = src;
		this.manualShowing.value = true;
		this.onChosen = onChosen;
		this.onClosed = onClosed;
		this.init();
	}
}

export const reactionPicker = new ReactionPicker();
