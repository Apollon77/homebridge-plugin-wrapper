import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
/* The AES counter-mode primitives of SRTP (RFC 3711 4.1.1 and 4.3.1). The keystream comes from one long-lived AES-128-ECB cipher per key encrypting counter
 * blocks, rather than from a fresh AES-128-CTR cipher per packet: ECB carries no state between blocks, which means one cipher serves every packet a context
 * protects, and the packet path creates no cipher. A packet's counter blocks are its IV with the block number in the last two octets, which RFC 3711 keeps
 * zero in the IV. The count never carries into the IV's other octets.
 */
// The AES block size in octets.
const BLOCK_LENGTH = 16;
/**
 * Creates the long-lived cipher that turns counter blocks into keystream under one key.
 * @param key - The AES-128 key.
 * @returns The cipher, padding off: every update returns exactly the blocks it was given.
 */
export function createKeystreamCipher(key) {
    const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
    cipher.setAutoPadding(false);
    return cipher;
}
/**
 * XORs into `data`, in place, the AES-CM keystream of the counter blocks that count up from `iv`: block `j` is `iv` with `j` in its last two octets,
 * big-endian. The blocks are encrypted as many at a time as `counters` holds, looping until `data` is covered, and a payload of any length takes the same
 * path a feed packet takes in one update.
 * @param cipher - The keystream cipher, from {@link createKeystreamCipher}.
 * @param iv - The packet's IV, its last two octets zero.
 * @param data - The octets to encrypt or decrypt.
 * @param counters - The work buffer the counter blocks are written to, a whole number of blocks long.
 */
export function applyKeystream(cipher, iv, data, counters) {
    const capacity = Math.floor(counters.length / BLOCK_LENGTH);
    let block = 0;
    for (let offset = 0; offset < data.length; offset += capacity * BLOCK_LENGTH) {
        const blocks = Math.min(capacity, Math.ceil((data.length - offset) / BLOCK_LENGTH));
        // One fill writes the IV into every counter block the update needs, one native call where a copy per block would make one for each block, and each
        // block's number then takes its last two octets.
        counters.fill(iv, 0, blocks * BLOCK_LENGTH);
        for (let index = 0; index < blocks; index++) {
            counters.writeUInt16BE(block + index, index * BLOCK_LENGTH + BLOCK_LENGTH - 2);
        }
        // The update's output is node:crypto's allocation, the one the packet path accepts.
        const keystream = cipher.update(counters.subarray(0, blocks * BLOCK_LENGTH));
        const end = Math.min(data.length, offset + blocks * BLOCK_LENGTH);
        for (let position = offset; position < end; position++) {
            data[position] ^= keystream[position - offset];
        }
        block += blocks;
    }
}
/**
 * Derives one session value from the master key and salt, RFC 3711 4.3.1 at a key derivation rate of zero: the master salt with `label` XORed into its
 * eighth octet and two zero octets appended is the IV of the keystream the master key generates, and the value is the first `length` octets of it.
 * @param masterKey - The 16-octet master key.
 * @param masterSalt - The 14-octet master salt.
 * @param label - The value's label: 0, 1 and 2 for the RTP encryption key, authentication key and salt, 3, 4 and 5 for SRTCP's.
 * @param length - The value's length in octets.
 * @returns The session value.
 */
export function deriveSessionKey(masterKey, masterSalt, label, length) {
    const iv = Buffer.alloc(BLOCK_LENGTH);
    masterSalt.copy(iv, 0, 0, BLOCK_LENGTH - 2);
    iv[7] ^= label;
    const value = Buffer.alloc(length);
    applyKeystream(createKeystreamCipher(masterKey), iv, value, Buffer.alloc(Math.ceil(length / BLOCK_LENGTH) * BLOCK_LENGTH));
    return value;
}
//# sourceMappingURL=keystream.js.map