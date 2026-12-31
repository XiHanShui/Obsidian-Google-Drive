/**
 * Pure TypeScript RFC 1321 MD5 implementation.
 * Produces lowercase 32-char hex digest matching Google Drive's md5Checksum,
 * with zero runtime dependencies (fully compatible with desktop + iOS/Android).
 */

const S = [
	7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
	5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
	4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
	6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const K = new Uint32Array(64);
for (let i = 0; i < 64; i++) {
	K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
}

const rotl = (x: number, c: number): number => ((x << c) | (x >>> (32 - c))) >>> 0;

const toHexLE = (word: number): string => {
	let hex = '';
	for (let i = 0; i < 4; i++) {
		hex += ((word >>> (i * 8)) & 0xff).toString(16).padStart(2, '0');
	}
	return hex;
};

export function md5(input: ArrayBuffer | Uint8Array): string {
	const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
	const byteLen = bytes.length;
	// 完整块直接从原始字节读取，仅为末尾填充分配空间。
	const fullLen = byteLen - byteLen % 64;
	const paddedLen = byteLen - fullLen < 56 ? 64 : 128;
	const buffer = new Uint8Array(paddedLen);
	buffer.set(bytes.subarray(fullLen));
	buffer[byteLen - fullLen] = 0x80;

	const tail = new DataView(buffer.buffer);
	const source = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const bitLenLow = (byteLen << 3) >>> 0;
	const bitLenHigh = Math.floor(byteLen / 0x20000000) >>> 0;
	tail.setUint32(paddedLen - 8, bitLenLow, true);
	tail.setUint32(paddedLen - 4, bitLenHigh, true);

	let a0 = 0x67452301;
	let b0 = 0xefcdab89;
	let c0 = 0x98badcfe;
	let d0 = 0x10325476;

	const M = new Uint32Array(16);

	for (let offset = 0; offset < fullLen + paddedLen; offset += 64) {
		const view = offset < fullLen ? source : tail;
		const start = offset < fullLen ? offset : offset - fullLen;
		for (let j = 0; j < 16; j++) {
			M[j] = view.getUint32(start + j * 4, true);
		}

		let A = a0;
		let B = b0;
		let C = c0;
		let D = d0;

		for (let i = 0; i < 64; i++) {
			let f: number;
			let g: number;
			if (i < 16) {
				f = (B & C) | (~B & D);
				g = i;
			} else if (i < 32) {
				f = (D & B) | (~D & C);
				g = (5 * i + 1) & 15;
			} else if (i < 48) {
				f = B ^ C ^ D;
				g = (3 * i + 5) & 15;
			} else {
				f = C ^ (B | ~D);
				g = (7 * i) & 15;
			}

			const temp = (A + f + (K[i] ?? 0) + (M[g] ?? 0)) >>> 0;
			A = D;
			D = C;
			C = B;
			B = (B + rotl(temp, S[i] ?? 0)) >>> 0;
		}

		a0 = (a0 + A) >>> 0;
		b0 = (b0 + B) >>> 0;
		c0 = (c0 + C) >>> 0;
		d0 = (d0 + D) >>> 0;
	}

	return toHexLE(a0) + toHexLE(b0) + toHexLE(c0) + toHexLE(d0);
}

export function md5String(text: string): string {
	return md5(new TextEncoder().encode(text));
}
