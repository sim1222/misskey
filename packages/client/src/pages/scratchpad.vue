<template>
<div class="iltifgqe">
	<div class="editor _panel blur _gap">
		<div ref="editorContainer" class="_code code scratchpad-editor"></div>
		<MkButton style="position: absolute; top: 8px; right: 8px;" primary @click="run()"><i class="fas fa-play"></i></MkButton>
	</div>

	<MkContainer :foldable="true" class="_gap">
		<template #header>{{ i18n.ts.output }}</template>
		<div class="bepmlvbi">
			<div v-for="log in logs" :key="log.id" class="log" :class="{ print: log.print }">{{ log.text }}</div>
		</div>
	</MkContainer>

	<div class="_gap">
		{{ i18n.ts.scratchpadDescription }}
	</div>
</div>
</template>

<script lang="ts" setup>
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { basicEditor } from 'prism-code-editor/setups';
import 'prism-code-editor/prism/languages/javascript';
import { AiScript, parse, utils } from '@syuilo/aiscript';
import MkContainer from '@/components/MkContainer.vue';
import MkButton from '@/components/MkButton.vue';
import { createAiScriptEnv } from '@/scripts/aiscript/api';
import * as os from '@/os';
import { $i } from '@/account';
import { i18n } from '@/i18n';
import { definePageMetadata } from '@/scripts/page-metadata';
import { Value } from '@syuilo/aiscript/built/interpreter/value';

const code = ref('');
const logs = ref<any[]>([]);

const saved = localStorage.getItem('scratchpad');
if (saved) {
	code.value = saved;
}

const editorContainer = ref<HTMLElement>();
let editor: ReturnType<typeof basicEditor> | undefined;

onMounted(() => {
	editor = basicEditor(editorContainer.value!, {
		language: 'javascript',
		theme: 'prism-okaidia',
		lineNumbers: false,
		value: code.value,
		onUpdate(value) {
			if (code.value !== value) code.value = value;
		},
	});
});

onBeforeUnmount(() => {
	editor?.remove();
});

watch(code, () => {
	localStorage.setItem('scratchpad', code.value);
	if (editor && editor.value !== code.value) editor.setOptions({ value: code.value });
});

async function run() {
	logs.value = [];
	const aiscript = new AiScript(createAiScriptEnv({
		storageKey: 'scratchpad',
		token: $i?.token,
	}), {
		in: (q: string) => {
			return new Promise(ok => {
				os.inputText({
					title: q,
				}).then(({ canceled, result: a }) => {
					ok(a);
				});
			});
		},
		out: (value: Value) => {
			logs.value.push({
				id: Math.random(),
				text: value.type === 'str' ? value.value : utils.valToString(value),
				print: true,
			});
		},
		log: (type: string, params: { val: Value }) => {
			switch (type) {
				case 'end': logs.value.push({
					id: Math.random(),
					text: utils.valToString(params.val, true),
					print: false,
				}); break;
				default: break;
			}
		},
	});

	let ast;
	try {
		ast = parse(code.value);
	} catch (error) {
		os.alert({
			type: 'error',
			text: 'Syntax error :(',
		});
		return;
	}
	try {
		await aiscript.exec(ast);
	} catch (error: any) {
		os.alert({
			type: 'error',
			text: error.message,
		});
	}
}

definePageMetadata({
	title: i18n.ts.scratchpad,
	icon: 'fas fa-terminal',
});
</script>

<style lang="scss" scoped>
.iltifgqe {
	padding: 16px;

	> .editor {
		position: relative;
	}

	.scratchpad-editor {
		display: grid;
	}
}

.bepmlvbi {
	padding: 16px;

	> .log {
		&:not(.print) {
			opacity: 0.7;
		}
	}
}
</style>
