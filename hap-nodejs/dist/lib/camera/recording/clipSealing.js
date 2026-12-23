import { Buffer } from 'node:buffer';
import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto';
// The content key's derivation from the Camera Key, and the length of each part of a sealed segment.
const CONTENT_KEY_INFO = 'HomeKit 1.0 CMAF Content';
const KEY_LENGTH = 32;
const IV_LENGTH = 16;
const TAG_LENGTH = 16;
// A key number takes the identifier's bits above its low 16, which carry the content key's tag, and must fit in 48 bits.
const KEY_NUMBER_LIMIT = 2n ** 48n;
const CONTENT_KEY_TAG = 0x4000n;
// The method a key line and a sealed start each name.
const METHOD = 'AES-256-GCM';
/**
 * Derives a clip's content key from the Camera Key a hub wrote: HKDF-SHA256 over the key with an empty salt and the content info, thirty-two bytes.
 * @param cameraKey - The Camera Key and its number.
 * @returns The content key and its identifier.
 * @throws RangeError for a key that is not thirty-two bytes long or a key number of 48 bits or more.
 */
export function contentKeyOf(cameraKey) {
    const { key, keyNumber } = cameraKey;
    if (key.length !== KEY_LENGTH) {
        throw new RangeError('A Camera Key must be thirty-two bytes long.');
    }
    if (keyNumber < 0n || keyNumber >= KEY_NUMBER_LIMIT) {
        throw new RangeError('A Camera Key\'s number must fit in 48 bits.');
    }
    return {
        identifier: (keyNumber << 16n) | CONTENT_KEY_TAG,
        key: Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), CONTENT_KEY_INFO, KEY_LENGTH)),
    };
}
/**
 * The attributes of the key lines a clip's playlists carry, naming the key its segments are sealed under.
 * @param contentKey - The clip's content key.
 * @returns The method and the key's address, its identifier in lowercase hexadecimal.
 */
export function keyAttributes(contentKey) {
    return `METHOD=${METHOD},URI="hksv3:${identifierOf(contentKey)}.key"`;
}
/**
 * Seals one segment whole under a clip's content key, an initialization segment as a media segment is. A segment may be handed in parts, which are read
 * as they stand, in order, and never joined: the cipher reads each in turn, and the sealed buffer is the one copy of the segment's bytes.
 * @param contentKey - The clip's content key.
 * @param parts - The segment, whole or in parts, in order.
 * @returns A fresh random 16-byte IV, the AES-256-GCM ciphertext of the segment with no additional data, and the 16-byte tag.
 */
export function seal(contentKey, ...parts) {
    const { ciphertext, iv, tag } = sealed(contentKey, parts);
    return Buffer.concat([
        iv,
        ...ciphertext,
        tag,
    ]);
}
/**
 * Seals a clip's start under its content key as the value of the date line its multivariant playlist carries: the start's ISO 8601 text in UTC, sealed as
 * {@link seal} seals a segment, its IV, ciphertext and tag each in standard base64 inside a JSON object that names the method and the key.
 * @param contentKey - The clip's content key.
 * @param start - The clip's start, in whole milliseconds since the Unix epoch.
 * @returns The standard base64 of the object as UTF-8, its members `method`, `iv`, `ciphertext`, `tag` and `kid` in that order, `kid` the key's
 * identifier as {@link keyAttributes} writes it in the key's address.
 */
export function sealStart(contentKey, start) {
    const { ciphertext, iv, tag } = sealed(contentKey, [
        Buffer.from(new Date(start).toISOString(), 'utf8'),
    ]);
    // The members stand in the order the date line's format names them, which is why they are not sorted.
    return Buffer.from(JSON.stringify({
        method: METHOD,
        iv: iv.toString('base64'),
        ciphertext: Buffer.concat(ciphertext).toString('base64'),
        tag: tag.toString('base64'),
        kid: identifierOf(contentKey),
    }), 'utf8').toString('base64');
}
// The key's identifier as its address and a sealed start name it, in lowercase hexadecimal.
function identifierOf(contentKey) {
    return contentKey.identifier.toString(16);
}
/* A plaintext sealed whole under a clip's content key, read from its parts in order: a fresh random 16-byte IV, the AES-256-GCM ciphertext with no
 * additional data in the parts the cipher gave it, and the 16-byte tag. The parts stay apart, which is why a sealed segment's bytes are copied once, into
 * the buffer that holds them.
 */
function sealed(contentKey, plaintext) {
    const iv = randomBytes(IV_LENGTH);
    const cipher = createCipheriv('aes-256-gcm', contentKey.key, iv, { authTagLength: TAG_LENGTH });
    const ciphertext = [
        ...plaintext.map(part => cipher.update(part)),
        cipher.final(),
    ];
    return {
        ciphertext,
        iv,
        tag: cipher.getAuthTag(),
    };
}
//# sourceMappingURL=clipSealing.js.map