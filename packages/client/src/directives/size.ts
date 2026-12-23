import { Directive } from 'vue';

type Value = { max?: number[]; min?: number[]; };

type Mounting = {
	value: Value;
	keyPrefix: string;
	observingIntersection: boolean;
	previousWidth: number;
};

const mountings = new Map<Element, Mounting>();

type ClassOrder = {
	add: string[];
	remove: string[];
};

const cache = new Map<string, ClassOrder>();

let sharedResizeObserver: ResizeObserver | null = null;
let sharedIntersectionObserver: IntersectionObserver | null = null;

function getResizeObserver(): ResizeObserver {
	if (!sharedResizeObserver) {
		sharedResizeObserver = new ResizeObserver(entries => {
			for (const entry of entries) calc(entry.target);
		});
	}
	return sharedResizeObserver;
}

function getIntersectionObserver(): IntersectionObserver {
	if (!sharedIntersectionObserver) {
		sharedIntersectionObserver = new IntersectionObserver(entries => {
			for (const entry of entries) {
				if (entry.isIntersecting) calc(entry.target);
			}
		});
	}
	return sharedIntersectionObserver;
}

function sameNumbers(a?: number[], b?: number[]): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function sameValue(a: Value, b: Value): boolean {
	return sameNumbers(a.max, b.max) && sameNumbers(a.min, b.min);
}

function getKeyPrefix(value: Value): string {
	return `${value.max ? value.max.join(',') : ''}|${value.min ? value.min.join(',') : ''}`;
}

function getClassOrder(width: number, queue: Value): ClassOrder {
	const getMaxClass = (v: number) => `max-width_${v}px`;
	const getMinClass = (v: number) => `min-width_${v}px`;

	return {
		add: [
			...(queue.max ? queue.max.filter(v => width <= v).map(getMaxClass) : []),
			...(queue.min ? queue.min.filter(v => width >= v).map(getMinClass) : []),
		],
		remove: [
			...(queue.max ? queue.max.filter(v => width > v).map(getMaxClass) : []),
			...(queue.min ? queue.min.filter(v => width < v).map(getMinClass) : []),
		]
	};
}

function applyClassOrder(el: Element, order: ClassOrder) {
	if (order.add.length > 0) el.classList.add(...order.add);
	if (order.remove.length > 0) el.classList.remove(...order.remove);
}

function calc(el: Element) {
	const info = mountings.get(el);
	if (!info) return;
	const width = el.clientWidth;

	if (info.previousWidth === width) return;

	// アクティベート前などでsrcが描画されていない場合
	if (!width) {
		// IntersectionObserverで表示検出する
		if (!info.observingIntersection) {
			info.observingIntersection = true;
			getIntersectionObserver().observe(el);
		}
		return;
	}
	if (info.observingIntersection) {
		info.observingIntersection = false;
		sharedIntersectionObserver?.unobserve(el);
	}

	info.previousWidth = width;

	const key = `${width}|${info.keyPrefix}`;
	const cached = cache.get(key);
	if (cached) {
		applyClassOrder(el, cached);
	} else {
		const order = getClassOrder(width, info.value);
		cache.set(key, order);
		applyClassOrder(el, order);
	}
}

export default {
	mounted(src, binding, vn) {
		mountings.set(src, {
			value: binding.value,
			keyPrefix: getKeyPrefix(binding.value),
			observingIntersection: false,
			previousWidth: 0,
		});

		calc(src);
		getResizeObserver().observe(src);
	},

	updated(src, binding, vn) {
		const info = mountings.get(src);
		if (!info || sameValue(info.value, binding.value)) return;
		info.value = binding.value;
		info.keyPrefix = getKeyPrefix(binding.value);
		calc(src);
	},

	unmounted(src, binding, vn) {
		const info = mountings.get(src);
		if (!info) return;
		sharedResizeObserver?.unobserve(src);
		if (info.observingIntersection) sharedIntersectionObserver?.unobserve(src);
		mountings.delete(src);
	}
} as Directive<Element, Value>;
