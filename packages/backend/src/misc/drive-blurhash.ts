import { encode } from 'blurhash';

const digits = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~';

// v12 rounded linear-to-sRGB values after adding 0.5. BlurHash 2 truncates
// instead. Only the four base83 digits for the average color are affected.
export function driveBlurhash(pixels: Uint8ClampedArray, width: number, height: number): string {
	const hash = encode(pixels, width, height, 7, 7);
	const scale = 1 / (width * height);
	const sums = [0, 0, 0];
	// Keep the encoder's column-major summation order near rounding boundaries.
	for (let x = 0; x < width; x++) {
		for (let y = 0; y < height; y++) {
			for (let channel = 0; channel < 3; channel++) {
				const value = pixels[4 * (y * width + x) + channel] / 255;
				sums[channel] += value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
			}
		}
	}
	let color = 0;
	for (const sum of sums) {
		const linear = Math.min(1, sum * scale);
		const srgb = linear <= 0.0031308 ? linear * 12.92 : 1.055 * linear ** (1 / 2.4) - 0.055;
		color = 256 * color + Math.round(255 * srgb + 0.5);
	}
	let dc = '';
	for (let i = 3; i >= 0; i--) dc += digits[Math.floor(color / 83 ** i) % 83];
	return hash.slice(0, 2) + dc + hash.slice(6);
}
