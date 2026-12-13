/**
 * SHA-256 (FIPS 180-4) in plain script, for pages where the browser withholds `crypto.subtle`
 * (FL-2063). It gives the same digest, only slower, and is used for content checksums alone.
 */
const primes: number[] = []
for (let candidate = 2; primes.length < 64; candidate++)
  if (primes.every((prime) => candidate % prime !== 0)) primes.push(candidate)
/** The first 32 bits of a root's fractional part, which is how the standard defines its constants. */
const fraction = (root: number) => ((root % 1) * 2 ** 32) | 0
const INITIAL = primes.slice(0, 8).map((prime) => fraction(Math.sqrt(prime)))
const ROUND = Int32Array.from(primes, (prime) => fraction(Math.cbrt(prime)))

/** Blocks hashed before the page gets a turn (8 MiB), so a large file does not freeze the editor. */
const BLOCKS_PER_TURN = 2 ** 17

const rotate = (value: number, by: number) => (value >>> by) | (value << (32 - by))

function compress(state: Int32Array, words: Int32Array, view: DataView, offset: number): void {
  for (let i = 0; i < 16; i++) words[i] = view.getInt32(offset + i * 4)
  for (let i = 16; i < 64; i++) {
    const x = words[i - 15]!
    const y = words[i - 2]!
    words[i] =
      words[i - 16]! +
      (rotate(x, 7) ^ rotate(x, 18) ^ (x >>> 3)) +
      words[i - 7]! +
      (rotate(y, 17) ^ rotate(y, 19) ^ (y >>> 10))
  }
  let a = state[0]!, b = state[1]!, c = state[2]!, d = state[3]!
  let e = state[4]!, f = state[5]!, g = state[6]!, h = state[7]!
  for (let i = 0; i < 64; i++) {
    const t1 =
      (h + (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) + ((e & f) ^ (~e & g)) + ROUND[i]! + words[i]!) | 0
    const t2 = ((rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0
    h = g; g = f; f = e; e = (d + t1) | 0
    d = c; c = b; b = a; a = (t1 + t2) | 0
  }
  state[0]! += a; state[1]! += b; state[2]! += c; state[3]! += d
  state[4]! += e; state[5]! += f; state[6]! += g; state[7]! += h
}

export async function sha256(data: BufferSource): Promise<ArrayBuffer> {
  const bytes = ArrayBuffer.isView(data)
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : new Uint8Array(data)
  const whole = bytes.length - (bytes.length % 64)
  // The last partial block, a 1 bit, zeros, then the length in bits.
  const tail = new Uint8Array(bytes.length - whole < 56 ? 64 : 128)
  tail.set(bytes.subarray(whole))
  tail[bytes.length - whole] = 0x80
  const tailView = new DataView(tail.buffer)
  tailView.setUint32(tail.length - 8, Math.floor(bytes.length / 2 ** 29))
  tailView.setUint32(tail.length - 4, (bytes.length * 8) >>> 0)

  const state = Int32Array.from(INITIAL)
  const words = new Int32Array(64)
  const view = new DataView(bytes.buffer, bytes.byteOffset, whole)
  for (let offset = 0, block = 1; offset < whole; offset += 64, block++) {
    compress(state, words, view, offset)
    if (block % BLOCKS_PER_TURN === 0) await new Promise((resolve) => setTimeout(resolve))
  }
  for (let offset = 0; offset < tail.length; offset += 64) compress(state, words, tailView, offset)

  const digest = new DataView(new ArrayBuffer(32))
  state.forEach((word, index) => digest.setInt32(index * 4, word))
  return digest.buffer
}
