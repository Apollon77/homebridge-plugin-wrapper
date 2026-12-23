import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
/* The accessory's side of pair setup's Secure Remote Password exchange: SRP-6a at the settings section 5.5.1 of the HAP specification fixes, SHA-512
 * as the hash H, the 3072-bit group of RFC 5054 with g of 5, and the session key K the hash of the premaster secret S. The arithmetic runs on BigInt
 * and the hashing on node:crypto. Every number of the group passes between these functions as its PAD, the number written big-endian in the 384 bytes
 * of N, which is the form HAP's test vectors print and a controller hashes. The controller's public key A alone is taken as the controller sent it: u
 * pads it, and M1 and M2 hash it as it came.
 */
// The length of N in bytes, which PAD writes every number of the group in.
const LENGTH = 384;
// The 3072-bit prime of RFC 5054 Appendix A, and its generator.
const N = BigInt(`0x${[
    'FFFFFFFF FFFFFFFF C90FDAA2 2168C234 C4C6628B 80DC1CD1 29024E08 8A67CC74 020BBEA6 3B139B22 514A0879 8E3404DD',
    'EF9519B3 CD3A431B 302B0A6D F25F1437 4FE1356D 6D51C245 E485B576 625E7EC6 F44C42E9 A637ED6B 0BFF5CB6 F406B7ED',
    'EE386BFB 5A899FA5 AE9F2411 7C4B1FE6 49286651 ECE45B3D C2007CB8 A163BF05 98DA4836 1C55D39A 69163FA8 FD24CF5F',
    '83655D23 DCA3AD96 1C62F356 208552BB 9ED52907 7096966D 670C354E 4ABC9804 F1746C08 CA18217C 32905E46 2E36CE3B',
    'E39E772C 180E8603 9B2783A2 EC07A28F B5C55DF0 6F4C52C9 DE2BCBF6 95581718 3995497C EA956AE5 15D22618 98FA0510',
    '15728E5A 8AAAC42D AD33170D 04507A33 A85521AB DF1CBA64 ECFB8504 58DBEF0A 8AEA7157 5D060C7D B3970F85 A6E1E4C7',
    'ABF5AE8C DB0933D7 1E8C94E0 4A25619D CEE3D226 1AD2EE6B F12FFA06 D98A0864 D8760273 3EC86A64 521F2B18 177B200C',
    'BBE11757 7A615D6C 770988C0 BAD946E2 08E24FA0 74E5AB31 43DB5BFC E0FD108E 4B82D120 A93AD2CA FFFFFFFF FFFFFFFF',
].join('').replaceAll(' ', '')}`);
const g = 5n;
// SHA-512 over the parts in order.
function H(...parts) {
    const hash = crypto.createHash('sha512');
    for (const part of parts) {
        hash.update(part);
    }
    return hash.digest();
}
// A byte string read as an unsigned big-endian number, the empty string as zero.
function toNumber(bytes) {
    return bytes.length === 0
        ? 0n
        : BigInt(`0x${bytes.toString('hex')}`);
}
// PAD: a number written big-endian in the 384 bytes of N. Every number of the group fits, and a secret that does not has no PAD and is refused.
function pad(value) {
    const hex = value.toString(16);
    if (hex.length > LENGTH * 2) {
        throw new RangeError('The number is longer than the modulus.');
    }
    return Buffer.from(hex.padStart(LENGTH * 2, '0'), 'hex');
}
// The bits every exponent here spans, each being a SHA-512 digest or narrower.
const EXPONENT_BITS = 512n;
// base^exponent mod N, doing the same work for every one of the exponent's bits: each bit squares and multiplies, and the bit only selects which product is
// kept. The exponents derive from the setup code and the session's secret, and a time that followed their set bits or their length would tell a timing
// observer something of them.
function modPow(base, exponent) {
    if (exponent < 0n || exponent >> EXPONENT_BITS !== 0n) {
        throw new RangeError('The exponent is wider than 512 bits.');
    }
    let result = 1n;
    let square = base % N;
    for (let bit = 0n; bit < EXPONENT_BITS; bit++) {
        const product = result * square % N;
        result = ((exponent >> bit) & 1n) === 1n
            ? product
            : result;
        square = square * square % N;
    }
    return result;
}
// The multiplier of SRP-6a, k = H(PAD(N) | PAD(g)).
const k = toNumber(H(pad(N), pad(g)));
// H(N) xor H(g), which M1 opens with: N hashed over its 384 bytes, and g over its one byte.
const hashG = H(Buffer.of(Number(g)));
const groupHash = H(pad(N)).map((byte, index) => byte ^ hashG[index]);
/**
 * The verifier v = g^x mod N, where x = H(s | H(I | ":" | p)).
 * @param salt - The salt s.
 * @param identity - The username I.
 * @param password - The password p, which pair setup takes as the setup code.
 * @returns PAD(v).
 */
export function verifier(salt, identity, password) {
    return pad(modPow(g, toNumber(H(salt, H(identity, Buffer.from(':'), password)))));
}
/**
 * The server's exponent b = H(PAD(secret) | PAD(v)), derived from random bytes rather than being them. Whoever learns b and sees B = k*v + g^b can
 * work out v, and the random bytes alone do not give b.
 * @param secret - The random bytes, read as an unsigned big-endian number.
 * @param v - PAD(v).
 * @returns b.
 */
export function serverExponent(secret, v) {
    return H(pad(toNumber(secret)), v);
}
/**
 * The server's public key B = (k*v + g^b) mod N.
 * @param v - PAD(v).
 * @param b - The server's exponent.
 * @returns PAD(B).
 */
export function serverPublicKey(v, b) {
    return pad((k * toNumber(v) + modPow(g, toNumber(b))) % N);
}
/**
 * The scrambling parameter u = H(PAD(A) | PAD(B)).
 * @param A - The controller's public key, as it sent it.
 * @param B - PAD(B).
 * @returns u.
 */
export function scramblingParameter(A, B) {
    return H(pad(toNumber(A)), B);
}
/**
 * The premaster secret S = (A * v^u)^b mod N.
 * @param A - The controller's public key.
 * @param v - PAD(v).
 * @param u - The scrambling parameter.
 * @param b - The server's exponent.
 * @returns PAD(S).
 */
export function premasterSecret(A, v, u, b) {
    return pad(modPow(toNumber(A) * modPow(toNumber(v), toNumber(u)), toNumber(b)));
}
/**
 * The session key K = H(PAD(S)).
 * @param S - PAD(S).
 * @returns K.
 */
export function sessionKey(S) {
    return H(S);
}
/**
 * The controller's proof M1 = H((H(N) xor H(g)) | H(I) | s | A | PAD(B) | K).
 * @param identity - The username I.
 * @param salt - The salt s.
 * @param A - The controller's public key, as it sent it.
 * @param B - PAD(B).
 * @param K - The session key.
 * @returns M1.
 */
export function clientProof(identity, salt, A, B, K) {
    return H(groupHash, H(identity), salt, A, B, K);
}
/**
 * The server's proof M2 = H(A | M1 | K).
 * @param A - The controller's public key, as it sent it.
 * @param M1 - The controller's proof.
 * @param K - The session key.
 * @returns M2.
 */
export function serverProof(A, M1, K) {
    return H(A, M1, K);
}
/**
 * The accessory's side of one pair setup's exchange. Built at M1, it gives B for M2. At M3 it takes the controller's public key A, checks the
 * controller's proof M1 and gives its own, M2, and it holds the session key K, from which M5 and M6 derive their keys.
 */
export class SRPServer {
    identity;
    salt;
    verifier;
    exponent;
    publicKey;
    session;
    /**
     * Computes v, b and B.
     * @param salt - The salt s, which M2 sends.
     * @param identity - The username I, `Pair-Setup` in pair setup.
     * @param password - The setup code.
     * @param secret - The random bytes b is derived from.
     */
    constructor(salt, identity, password, secret) {
        this.identity = identity;
        this.salt = salt;
        this.verifier = verifier(salt, identity, password);
        this.exponent = serverExponent(secret, this.verifier);
        this.publicKey = serverPublicKey(this.verifier, this.exponent);
    }
    /**
     * @returns PAD(B), the server's public key.
     */
    computeB() {
        return this.publicKey;
    }
    /**
     * Takes the controller's public key and computes u, S, K, M1 and M2. It throws for an A longer than the 384 bytes of N, which has no PAD, and for an
     * A outside 2 to N - 1, which is no public key of the group: an A of 0 mod N would fix S, and with it K, without the setup code, and an A of 1 is g^0, a
     * key with no secret behind it.
     * @param A - The controller's public key, as it sent it.
     */
    setA(A) {
        if (A.length > LENGTH) {
            throw new RangeError('The client public key is longer than the modulus.');
        }
        const value = toNumber(A);
        if (value <= 1n || value >= N) {
            throw new RangeError('The client public key is outside 2 to N - 1.');
        }
        const K = sessionKey(premasterSecret(A, this.verifier, scramblingParameter(A, this.publicKey), this.exponent));
        const M1 = clientProof(this.identity, this.salt, A, this.publicKey, K);
        const M2 = serverProof(A, M1, K);
        this.session = { K, M1, M2 };
    }
    /**
     * Compares the controller's proof with M1 in constant time, and throws for a proof that differs, the mark of a wrong setup code.
     * @param M1 - The controller's proof.
     */
    checkM1(M1) {
        const expected = this.established().M1;
        if (M1.length !== expected.length || !crypto.timingSafeEqual(M1, expected)) {
            throw new Error('The client proof does not match.');
        }
    }
    /**
     * @returns M2, the server's proof.
     */
    computeM2() {
        return this.established().M2;
    }
    /**
     * @returns K, the session key.
     */
    computeK() {
        return this.established().K;
    }
    // The values setA computed, which nothing reads before it has run.
    established() {
        if (!this.session) {
            throw new Error('The client public key has not been set.');
        }
        return this.session;
    }
}
//# sourceMappingURL=srp.js.map