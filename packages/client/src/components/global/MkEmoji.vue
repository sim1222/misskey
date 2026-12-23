<template>
<img v-if="customEmoji" class="mk-emoji custom" :class="{ normal, noStyle }" :src="(url) ?? undefined" :alt="(alt) ?? undefined" :title="(alt) ?? undefined" decoding="async"/>
<img v-else-if="char && !useOsNativeEmojis" class="mk-emoji" :src="(url) ?? undefined" :alt="(alt) ?? undefined" :title="(alt) ?? undefined" decoding="async"/>
<span v-else-if="char && useOsNativeEmojis">{{ char }}</span>
<span v-else>{{ emoji }}</span>
</template>

<script lang="ts" setup>
import { computed } from 'vue';

import { getStaticImageUrl } from '@/scripts/get-static-image-url';
import { char2filePath } from '@/scripts/twemoji-base';
import { defaultStore } from '@/store';
import { emojisByName } from '@/instance';

const props = defineProps<{
	emoji: string;
	normal?: boolean;
	noStyle?: boolean;
	customEmojis?: { name: string; url: string | null }[];
	isReaction?: boolean;
}>();

const isCustom = computed(() => props.emoji.startsWith(':'));
const char = computed(() => isCustom.value ? null : props.emoji);
const useOsNativeEmojis = computed(() => defaultStore.state.useOsNativeEmojis && !props.isReaction);
const customEmoji = computed(() => {
	if (!isCustom.value) return null;
	const name = props.emoji.slice(1, -1);
	if (props.customEmojis != null) {
		return props.customEmojis.find(x => x.name === name);
	}
	return emojisByName.value.get(name);
});
const imageSrc = defaultStore.state.disableShowingAnimatedImages
	? getStaticImageUrl(customEmoji.value?.url)
	: customEmoji.value?.url;
const url = char.value ?
	char2filePath(char.value)
	:
	defaultStore.state.mediaProxy ?
		defaultStore.state.mediaProxy + '?url=' + imageSrc
		:
		imageSrc;

const alt = computed(() => customEmoji.value ? `:${customEmoji.value.name}:` : char.value);
</script>

<style lang="scss" scoped>
.mk-emoji {
	height: 1.25em;
	vertical-align: -0.25em;

	&.custom {
		height: 2.5em;
		vertical-align: middle;
		transition: transform 0.2s ease;

		&:hover {
			transform: scale(1.2);
		}

		&.normal {
			height: 1.25em;
			vertical-align: -0.25em;

			&:hover {
				transform: none;
			}
		}
	}

	&.noStyle {
		height: auto !important;
	}
}
</style>
