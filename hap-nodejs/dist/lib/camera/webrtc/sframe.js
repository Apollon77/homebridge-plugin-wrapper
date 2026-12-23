import { Buffer } from 'node:buffer';
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
/* SFrame (RFC 9605) as HomeKit's WebRTC streams build it, in both directions: the engine seals what the camera sends and opens a viewer's voice, by one
 * construction read forwards and backwards. One session key keys every stream of a session, each stream under a secret of its own drawn from that key and
 * the SSRC that keys the stream, which stands where RFC 9605 has the base key; the key and the salt come from that secret under the RFC's labels, and the
 * nonce, the header and the tag are the RFC's, with no metadata. One whole encoded frame is one ciphertext, cut across RTP payloads each behind the octet
 * that marks its place in the ciphertext.
 */
// A stream's secret: HKDF-SHA-512 of the session key, with the stream's SSRC in four octets as the salt and this info, 64 octets.
const STREAM_SECRET_INFO = 'SFrame 1.0 RTP Stream';
const STREAM_SECRET_LENGTH = 64;
// The labels a stream's keys and salt are derived under from its secret, each followed by the key ID in eight octets and the suite in two. Each label ends
// in a space, which the derivation covers.
const KEY_LABEL = Buffer.from('SFrame 1.0 Secret key ');
const SALT_LABEL = Buffer.from('SFrame 1.0 Secret salt ');
// Every suite of HomeKit's streams is AES-256 in counter mode with an HMAC-SHA-512 tag: the 32-octet encryption key and the 64-octet authentication key
// derived as one run, and a salt of the nonce's length.
const ENCRYPTION_KEY_LENGTH = 32;
const AUTHENTICATION_KEY_LENGTH = 64;
const NONCE_LENGTH = 12;
// The counter block the cipher starts from is the nonce and four octets of zero, the block count AES-256 in counter mode steps.
const COUNTER_BLOCK_LENGTH = 16;
// The widest count a header carries, eight octets, past which a stream's key can seal nothing.
const COUNTER_LIMIT = 0xffffffffffffffffn;
// A header's config byte: the flag that marks a key ID written after it and the three bits that carry the ID or its length, then the same for the counter.
// A value under 8 sits in its three bits, and a larger one is written in the fewest octets that hold it, its length less one in the bits.
const KEY_EXTENDED = 0x80;
const KEY_SHIFT = 4;
const COUNTER_EXTENDED = 0x08;
const VALUE_BITS = 0x07;
const INLINE_LIMIT = 8n;
// The octet before each RTP payload of a ciphertext: its first bit marks the payload that opens the ciphertext and its second the one that closes it. A
// payload holding the whole ciphertext carries both.
export const FIRST_PAYLOAD = 0x80;
export const LAST_PAYLOAD = 0x40;
/**
 * The suite a video stream is sealed under, identifier 6 with a ten-octet tag, outside RFC 9605's registry.
 */
export const SFRAME_VIDEO_SUITE = { identifier: 6, tagLength: 10 };
/**
 * The suite an audio stream is sealed under, identifier 8 with a four-octet tag, outside RFC 9605's registry.
 */
export const SFRAME_AUDIO_SUITE = { identifier: 8, tagLength: 4 };
/**
 * Derives what one stream seals and opens under, each value once for the stream and its key ID.
 * @param stream - The stream's key ID, the session key, the SSRC that keys the stream and the stream's suite.
 * @param stream.keyId - The key ID the stream's headers carry, a 64-bit value.
 * @param stream.sessionKey - The session's key.
 * @param stream.ssrc - The SSRC that keys the stream: for a stream the camera sends, the SSRC the stream was set up with, which its section names, whatever
 * a packet's own SSRC reads; for a viewer's voice, which no section names, the voice stream's own SSRC.
 * @param stream.suite - The stream's suite.
 * @returns The stream's secret, keys and salt, with its key ID and suite.
 */
export function deriveStreamKeys(stream) {
    const { keyId, sessionKey, ssrc, suite } = stream;
    const ssrcOctets = Buffer.alloc(4);
    const label = Buffer.alloc(10);
    ssrcOctets.writeUInt32BE(ssrc);
    label.writeBigUInt64BE(keyId);
    label.writeUInt16BE(suite.identifier, 8);
    const secret = Buffer.from(hkdfSync('sha512', sessionKey, ssrcOctets, STREAM_SECRET_INFO, STREAM_SECRET_LENGTH));
    const keys = Buffer.from(hkdfSync('sha512', secret, Buffer.alloc(0), Buffer.concat([KEY_LABEL, label]), ENCRYPTION_KEY_LENGTH + AUTHENTICATION_KEY_LENGTH));
    const salt = Buffer.from(hkdfSync('sha512', secret, Buffer.alloc(0), Buffer.concat([SALT_LABEL, label]), NONCE_LENGTH));
    return {
        authenticationKey: keys.subarray(ENCRYPTION_KEY_LENGTH),
        encryptionKey: keys.subarray(0, ENCRYPTION_KEY_LENGTH),
        keyId,
        salt,
        secret,
        suite,
    };
}
/**
 * Zeroes what a stream seals and opens under: its secret, both keys and its salt, every value its derivation made.
 * @param keys - The stream's keys.
 */
export function zeroStreamKeys(keys) {
    keys.secret.fill(0);
    keys.encryptionKey.fill(0);
    keys.authenticationKey.fill(0);
    keys.salt.fill(0);
}
// The octets a header value takes after the config byte: none for a value the config byte carries, and otherwise the fewest that hold it.
function valueLength(value) {
    if (value < INLINE_LIMIT) {
        return 0;
    }
    let length = 1;
    while ((value >> BigInt(8 * length)) > 0n) {
        length++;
    }
    return length;
}
// Writes a header value big-endian in its octets.
function writeValue(header, offset, value, length) {
    for (let index = length - 1; index >= 0; index--) {
        header[offset + index] = Number(value & 0xffn);
        value >>= 8n;
    }
}
/**
 * Writes the SFrame header RFC 9605 defines for a key ID and a counter, each in its config byte's bits while under 8 and otherwise after it.
 * @param keyId - The key ID.
 * @param counter - The counter.
 * @returns The header.
 */
export function sframeHeader(keyId, counter) {
    const keyLength = valueLength(keyId);
    const counterLength = valueLength(counter);
    const header = Buffer.alloc(1 + keyLength + counterLength);
    const keyBits = keyLength
        ? KEY_EXTENDED | ((keyLength - 1) << KEY_SHIFT)
        : Number(keyId) << KEY_SHIFT;
    const counterBits = counterLength
        ? COUNTER_EXTENDED | (counterLength - 1)
        : Number(counter);
    header[0] = keyBits | counterBits;
    writeValue(header, 1, keyId, keyLength);
    writeValue(header, 1 + keyLength, counter, counterLength);
    return header;
}
// Reads a header value big-endian from its octets.
function readValue(data, offset, length) {
    let value = 0n;
    for (let index = 0; index < length; index++) {
        value = (value << 8n) | BigInt(data[offset + index]);
    }
    return value;
}
/**
 * Reads the SFrame header RFC 9605 writes at a ciphertext's start: the key ID and the counter, each from its config byte's bits or from the octets after
 * it that the bits give the length of, and the octets the header takes.
 * @param ciphertext - The ciphertext.
 * @returns The header, or `undefined` for a ciphertext shorter than the header its config byte states, an empty one among them.
 */
export function readSFrameHeader(ciphertext) {
    if (ciphertext.length === 0) {
        return undefined;
    }
    const config = ciphertext[0];
    const keyBits = (config >> KEY_SHIFT) & VALUE_BITS;
    const counterBits = config & VALUE_BITS;
    const keyLength = (config & KEY_EXTENDED)
        ? keyBits + 1
        : 0;
    const counterLength = (config & COUNTER_EXTENDED)
        ? counterBits + 1
        : 0;
    const length = 1 + keyLength + counterLength;
    if (ciphertext.length < length) {
        return undefined;
    }
    return {
        counter: counterLength
            ? readValue(ciphertext, 1 + keyLength, counterLength)
            : BigInt(counterBits),
        keyId: keyLength
            ? readValue(ciphertext, 1, keyLength)
            : BigInt(keyBits),
        length,
    };
}
// The counter block a frame's cipher starts from: the salt with the counter in eight octets laid over its last eight by XOR, the nonce, then four zero
// octets.
function counterBlock(salt, counter) {
    const block = Buffer.alloc(COUNTER_BLOCK_LENGTH);
    salt.copy(block);
    block.writeBigUInt64BE(block.readBigUInt64BE(NONCE_LENGTH - 8) ^ counter, NONCE_LENGTH - 8);
    return block;
}
/**
 * The nonce a frame is sealed under: the stream's salt with the counter in eight octets laid over its last eight by XOR.
 * @param salt - The stream's salt.
 * @param counter - The frame's counter.
 * @returns The twelve-octet nonce.
 */
export function sframeNonce(salt, counter) {
    return counterBlock(salt, counter).subarray(0, NONCE_LENGTH);
}
// A ciphertext's tag, the one computation the sealer writes and the opener checks: HMAC-SHA-512 under the stream's authentication key over the header's
// and the encrypted frame's lengths, the tag's length, the nonce, the header and the encrypted frame, cut to the suite's tag length.
function tagOf(keys, nonce, header, body) {
    const { tagLength } = keys.suite;
    const lengths = Buffer.alloc(24);
    lengths.writeBigUInt64BE(BigInt(header.length), 0);
    lengths.writeBigUInt64BE(BigInt(body.length), 8);
    lengths.writeBigUInt64BE(BigInt(tagLength), 16);
    return createHmac('sha512', keys.authenticationKey).update(lengths).update(nonce).update(header).update(body).digest().subarray(0, tagLength);
}
/**
 * Seals one whole frame under a stream's keys at a counter: the header, the frame encrypted under AES-256 in counter mode, and the tag, HMAC-SHA-512 over
 * the header's and the encrypted frame's lengths, the tag's length, the nonce, the header and the encrypted frame, cut to the suite's tag length.
 * @param keys - The stream's keys.
 * @param counter - The frame's counter, used once under the stream's key.
 * @param frame - The frame.
 * @returns The ciphertext, its header first and its tag last.
 * @throws RangeError for a counter past the widest a header carries.
 */
export function sealSFrame(keys, counter, frame) {
    if (counter > COUNTER_LIMIT) {
        throw new RangeError('An SFrame counter past 2^64 - 1 cannot be sealed, because no header carries it.');
    }
    const header = sframeHeader(keys.keyId, counter);
    const block = counterBlock(keys.salt, counter);
    const ciphertext = Buffer.alloc(header.length + frame.length + keys.suite.tagLength);
    const body = ciphertext.subarray(header.length, header.length + frame.length);
    const cipher = createCipheriv('aes-256-ctr', keys.encryptionKey, block);
    header.copy(ciphertext);
    cipher.update(frame).copy(body);
    cipher.final();
    tagOf(keys, block.subarray(0, NONCE_LENGTH), header, body).copy(ciphertext, header.length + body.length);
    return ciphertext;
}
/**
 * Opens one ciphertext under a stream's keys: the tag is computed as the sealer computes it and compared with the ciphertext's own in constant time, and
 * the encrypted frame is decrypted, under the counter block the sealer builds from the header's counter, only once the tag holds. Nothing is decrypted
 * for a ciphertext that does not open.
 * @param keys - The stream's keys for the key ID the header names.
 * @param header - The ciphertext's header, as {@link readSFrameHeader} reads it.
 * @param ciphertext - The ciphertext, its header first and its tag last.
 * @returns The frame, in a buffer of its own, or `undefined` for a ciphertext shorter than its header and the suite's tag or one whose tag does not hold.
 */
export function openSFrame(keys, header, ciphertext) {
    const end = ciphertext.length - keys.suite.tagLength;
    if (end < header.length) {
        return undefined;
    }
    const block = counterBlock(keys.salt, header.counter);
    const body = ciphertext.subarray(header.length, end);
    if (!timingSafeEqual(tagOf(keys, block.subarray(0, NONCE_LENGTH), ciphertext.subarray(0, header.length), body), ciphertext.subarray(end))) {
        return undefined;
    }
    const decipher = createDecipheriv('aes-256-ctr', keys.encryptionKey, block);
    const frame = decipher.update(body);
    decipher.final();
    return frame;
}
/**
 * Cuts a ciphertext into RTP payloads of at most a size, each a buffer of its own: the octet that marks the payload's place first, `0x80` on the first,
 * `0x00` on one in the middle, `0x40` on the last and `0xC0` on one that holds the ciphertext whole, then the ciphertext's octets.
 * @param ciphertext - The ciphertext.
 * @param payloadSize - The most octets a payload takes, its octet in front among them.
 * @returns The payloads, in order.
 */
export function sframePayloads(ciphertext, payloadSize) {
    const pieceSize = payloadSize - 1;
    const payloads = [];
    for (let start = 0; start < ciphertext.length; start += pieceSize) {
        const end = Math.min(start + pieceSize, ciphertext.length);
        const payload = Buffer.alloc(1 + end - start);
        if (start === 0) {
            payload[0] |= FIRST_PAYLOAD;
        }
        if (end === ciphertext.length) {
            payload[0] |= LAST_PAYLOAD;
        }
        ciphertext.copy(payload, 1, start, end);
        payloads.push(payload);
    }
    return payloads;
}
/**
 * The sealer of one stream: its keys, held from their derivation to its disposal, and its count, from zero, which every seal steps once. No count is
 * sealed twice under the stream's key whatever the stream's source or its viewer does.
 */
export class SFrameSealer {
    keys;
    count = 0n;
    /**
     * Takes a stream's keys, which the sealer zeroes at its disposal.
     * @param keys - The stream's keys.
     */
    constructor(keys) {
        this.keys = keys;
    }
    /**
     * Seals one whole frame at the stream's next count.
     * @param frame - The frame.
     * @returns The ciphertext.
     * @throws RangeError once the stream has sealed its widest count.
     */
    seal(frame) {
        const ciphertext = sealSFrame(this.keys, this.count, frame);
        this.count++;
        return ciphertext;
    }
    // Zeroes the stream's secret, keys and salt, every copy the sealer derived.
    [Symbol.dispose]() {
        zeroStreamKeys(this.keys);
    }
}
//# sourceMappingURL=sframe.js.map