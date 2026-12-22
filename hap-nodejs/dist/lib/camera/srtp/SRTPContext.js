import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import { counted } from '../../util/counted.js';
import { RTP_HEADER_LENGTH, SEQUENCE_RANGE } from '../rtp/packetRules.js';
import { applyKeystream, createKeystreamCipher, deriveSessionKey } from './keystream.js';
/* The SRTP context of one session and direction, carrying one stream: AES_CM_128_HMAC_SHA1_80 alone, no MKI, a ten-octet tag, and the session values RFC
 * 3711 4.3.1 derives at a key derivation rate of zero. The 48-bit packet index is carried as its rollover counter and sequence number, each a Number and
 * each written into the IV where the index lands. The packet path stays in Number arithmetic, and the packet methods allocate nothing in our own JavaScript
 * beyond subarray views: the keystream cipher's update output and the tag's two SHA-1 digests are node:crypto's. A context takes a plain packet of at most
 * 1500 octets, one Ethernet payload, which with its ROC or SRTCP index fills its tag work buffer, and refuses a longer one: no work buffer ever grows.
 */
const MASTER_KEY_LENGTH = 16;
const MASTER_SALT_LENGTH = 14;
const SESSION_KEY_LENGTH = 16;
const SESSION_SALT_LENGTH = 14;
const AUTH_KEY_LENGTH = 20;
const TAG_LENGTH = 10;
const RTCP_HEADER_LENGTH = 8;
const SRTCP_INDEX_LENGTH = 4;
/**
 * The longest plain packet a context protects or unprotects, one Ethernet payload. A reader that hands a context what it received holds the same bound,
 * and no packet the reader kept is too long for the context.
 */
export const PLAIN_PACKET_LIMIT = 1500;
// The longest message a tag covers: the longest plain packet and the ROC or SRTCP index after it.
const TAG_MESSAGE_LIMIT = PLAIN_PACKET_LIMIT + SRTCP_INDEX_LENGTH;
// HMAC-SHA1 (RFC 2104): SHA-1's block and digest lengths, and the pads the authentication key is XORed with for the inner and the outer hash.
const SHA1_BLOCK_LENGTH = 64;
const SHA1_DIGEST_LENGTH = 20;
const INNER_PAD = 0x36;
const OUTER_PAD = 0x5C;
// The counter blocks one keystream update encrypts, enough for a 1378-octet feed payload in one update.
const COUNTER_BLOCKS = 96;
// The labels RFC 3711 4.3.1 derives each session value under.
const RTP_ENCRYPTION_LABEL = 0;
const RTP_AUTH_LABEL = 1;
const RTP_SALT_LABEL = 2;
const RTCP_ENCRYPTION_LABEL = 3;
const RTCP_AUTH_LABEL = 4;
const RTCP_SALT_LABEL = 5;
// The distance RFC 3711 3.3.1 reads a sequence number as a wrap or a reordering beyond, half the sequence number's range, whose wraps the rollover
// counter counts in the packet index, and the rollover counter's 32-bit range.
const SEQUENCE_HALF = SEQUENCE_RANGE / 2;
const ROC_RANGE = 0x100000000;
// The SRTCP index's range, and the E flag that marks an encrypted SRTCP packet.
const SRTCP_INDEX_RANGE = 0x80000000;
const SRTCP_E_FLAG = 0x80000000;
// The replay window RFC 3711 3.3.2 sets as its minimum: an index this many or more behind the highest one accepted is refused.
const REPLAY_WINDOW = 64;
/**
 * The length of an RTP packet's header: twelve octets, its CSRCs, and the extension its X bit announces, whose length word is read only when the packet holds
 * the extension's four-octet header.
 * @param packet - The RTP packet.
 * @returns The header's length, or `undefined` for a packet shorter than twelve octets or than the header it announces.
 */
export function rtpHeaderLength(packet) {
    if (packet.length < RTP_HEADER_LENGTH) {
        return undefined;
    }
    let length = RTP_HEADER_LENGTH + (packet[0] & 0x0F) * 4;
    if (packet[0] & 0x10) {
        if (packet.length < length + 4) {
            return undefined;
        }
        length += 4 + packet.readUInt16BE(length + 2) * 4;
    }
    return packet.length < length
        ? undefined
        : length;
}
/* The replay window RFC 3711 3.3.2 keeps over one stream's packet index: the highest index accepted, unset before the first, and the window behind it as a
 * bit field of two words, allocated once, where bit n, counting from the first word's lowest bit, records whether the index n behind the highest was
 * accepted. A context keeps one over the RTP index of the packets it unprotects and one over the SRTCP index, each apart from the other.
 */
class ReplayWindow {
    highest;
    words = new Uint32Array(REPLAY_WINDOW / 32);
    // Whether the window admits an index: one ahead of the highest accepted always, and one behind it while it sits inside the window unseen.
    unseen(index) {
        const highest = this.highest;
        if (highest === undefined || index > highest) {
            return true;
        }
        const behind = highest - index;
        return behind < REPLAY_WINDOW && (this.words[behind >>> 5] & (1 << (behind & 31))) === 0;
    }
    /* Records an index the window admitted. An index ahead of the highest shifts the window by the distance between them, the bits that pass its far end
     * falling away, and becomes the highest at bit zero; an index behind the highest sets its own bit. Each word is a 32-bit lane, and the shift carries the
     * first word's top bits into the second.
     */
    accept(index) {
        const highest = this.highest;
        const words = this.words;
        if (highest !== undefined && index <= highest) {
            const behind = highest - index;
            words[behind >>> 5] |= 1 << (behind & 31);
            return;
        }
        const distance = highest === undefined
            ? REPLAY_WINDOW
            : index - highest;
        if (distance >= REPLAY_WINDOW) {
            words[0] = 0;
            words[1] = 0;
        }
        else if (distance >= 32) {
            words[1] = words[0] << (distance - 32);
            words[0] = 0;
        }
        else {
            words[1] = (words[1] << distance) | (words[0] >>> (32 - distance));
            words[0] = words[0] << distance;
        }
        words[0] |= 1;
        this.highest = index;
    }
    // Zeroes the window and forgets the highest index, as the context that holds it is disposed.
    [Symbol.dispose]() {
        this.words.fill(0);
        this.highest = undefined;
    }
}
/**
 * The SRTP context of one session and direction. A context keeps one RTP index, its rollover counter and highest sequence number: it either protects one
 * stream's RTP packets or unprotects them, never both. Each stream a session sends takes a context of its own, which protects its RTP and SRTCP packets and
 * keeps the SRTCP index, and a context under the peer's master key and salt unprotects the RTP and SRTCP packets of a stream the session receives, keeping
 * a replay window over the RTP index and another over the SRTCP index, which is why each received stream takes one too.
 */
export class SRTPContext {
    rtpCipher;
    rtpSalt;
    rtcpCipher;
    rtcpSalt;
    // Each stream's tag work buffers, built once from its authentication key: the inner one holds the key XOR the inner pad, with room behind it for the
    // longest message a tag covers, and the outer one the key XOR the outer pad, with room for the inner digest.
    rtpInner;
    rtpOuter;
    rtcpInner;
    rtcpOuter;
    // The work buffers, allocated once: the IV block, the counter blocks the keystream is generated from, and the ROC word the tag authenticates.
    iv = Buffer.alloc(16);
    counters = Buffer.alloc(COUNTER_BLOCKS * 16);
    roc = Buffer.alloc(4);
    // The context's one RTP index: the highest sequence number protected or unprotected, unset before the first packet, and the rollover counter beside it.
    // Protect and unprotect estimate and advance the same index: a context that did both would read one stream's packets against the other's.
    highestSequence;
    rolloverCounter = 0;
    srtcpIndex = 0;
    disposed = false;
    // The replay windows of the packets the context unprotects, one over the RTP index and one over the SRTCP index.
    rtpWindow = new ReplayWindow();
    rtcpWindow = new ReplayWindow();
    /**
     * Derives the session values of the RTP and SRTCP streams from the master key and salt.
     * @param masterKey - The 16-octet master key.
     * @param masterSalt - The 14-octet master salt.
     */
    constructor(masterKey, masterSalt) {
        if (masterKey.length !== MASTER_KEY_LENGTH) {
            throw new TypeError(`The SRTP context takes a ${MASTER_KEY_LENGTH}-octet master key, but the key has ${counted(masterKey.length, 'octet')}.`);
        }
        if (masterSalt.length !== MASTER_SALT_LENGTH) {
            throw new TypeError(`The SRTP context takes a ${MASTER_SALT_LENGTH}-octet master salt, but the salt has ${counted(masterSalt.length, 'octet')}.`);
        }
        const rtpAuthKey = deriveSessionKey(masterKey, masterSalt, RTP_AUTH_LABEL, AUTH_KEY_LENGTH);
        const rtcpAuthKey = deriveSessionKey(masterKey, masterSalt, RTCP_AUTH_LABEL, AUTH_KEY_LENGTH);
        this.rtpCipher = SRTPContext.cipherOf(deriveSessionKey(masterKey, masterSalt, RTP_ENCRYPTION_LABEL, SESSION_KEY_LENGTH));
        this.rtpSalt = deriveSessionKey(masterKey, masterSalt, RTP_SALT_LABEL, SESSION_SALT_LENGTH);
        this.rtpInner = SRTPContext.padded(rtpAuthKey, INNER_PAD, TAG_MESSAGE_LIMIT);
        this.rtpOuter = SRTPContext.padded(rtpAuthKey, OUTER_PAD, SHA1_DIGEST_LENGTH);
        this.rtcpCipher = SRTPContext.cipherOf(deriveSessionKey(masterKey, masterSalt, RTCP_ENCRYPTION_LABEL, SESSION_KEY_LENGTH));
        this.rtcpSalt = deriveSessionKey(masterKey, masterSalt, RTCP_SALT_LABEL, SESSION_SALT_LENGTH);
        this.rtcpInner = SRTPContext.padded(rtcpAuthKey, INNER_PAD, TAG_MESSAGE_LIMIT);
        this.rtcpOuter = SRTPContext.padded(rtcpAuthKey, OUTER_PAD, SHA1_DIGEST_LENGTH);
        // Each authentication key lives on only in its pads, which is why it is zeroed once its pads are built, as an encryption key is once its cipher holds it.
        rtpAuthKey.fill(0);
        rtcpAuthKey.fill(0);
    }
    /**
     * Protects an RTP packet into `output`: its payload, padding included, encrypted and the authentication tag appended. A packet shorter than the header it
     * announces, or longer than 1500 octets, one Ethernet payload, is refused with a `RangeError`.
     * @param packet - The RTP packet.
     * @param output - The buffer the SRTP packet is written to, at least ten octets longer than the packet.
     * @returns The SRTP packet's length.
     */
    protect(packet, output) {
        this.assertLive();
        const headerLength = rtpHeaderLength(packet);
        if (headerLength === undefined) {
            throw new RangeError(`The RTP packet holds ${counted(packet.length, 'octet')}, fewer than the header it announces.`);
        }
        if (output.length < packet.length + TAG_LENGTH) {
            throw new RangeError(`The SRTP output holds ${counted(output.length, 'octet')}, but the packet needs ${packet.length + TAG_LENGTH}.`);
        }
        if (packet.length > PLAIN_PACKET_LIMIT) {
            throw new RangeError(`The RTP packet holds ${packet.length} octets, more than the ${PLAIN_PACKET_LIMIT} a context protects.`);
        }
        const sequence = packet.readUInt16BE(2);
        const roc = this.estimateRolloverCounter(sequence);
        this.writeRTPIV(packet, roc);
        packet.copy(output, 0, 0, packet.length);
        applyKeystream(this.rtpCipher, this.iv, output.subarray(headerLength, packet.length), this.counters);
        // The tag is the first ten octets of HMAC-SHA1 over the packet, then the ROC.
        SRTPContext.tag(this.rtpInner, this.rtpOuter, output.subarray(0, packet.length), this.roc).copy(output, packet.length, 0, TAG_LENGTH);
        this.advance(sequence, roc);
        return packet.length + TAG_LENGTH;
    }
    /**
     * Protects an RTCP packet into `output`: everything after its first eight octets encrypted, the E flag and the SRTCP index appended, then the tag. A
     * packet shorter than its header, or longer than 1500 octets, one Ethernet payload, is refused with a `RangeError`.
     * @param packet - The RTCP packet, a compound packet included.
     * @param output - The buffer the SRTCP packet is written to, at least fourteen octets longer than the packet.
     * @returns The SRTCP packet's length.
     */
    protectRTCP(packet, output) {
        this.assertLive();
        if (packet.length < RTCP_HEADER_LENGTH) {
            throw new RangeError(`The RTCP packet holds ${counted(packet.length, 'octet')}, fewer than the ${RTCP_HEADER_LENGTH} of its header.`);
        }
        const length = packet.length + SRTCP_INDEX_LENGTH + TAG_LENGTH;
        if (output.length < length) {
            throw new RangeError(`The SRTCP output holds ${counted(output.length, 'octet')}, but the packet needs ${length}.`);
        }
        if (packet.length > PLAIN_PACKET_LIMIT) {
            throw new RangeError(`The RTCP packet holds ${packet.length} octets, more than the ${PLAIN_PACKET_LIMIT} a context protects.`);
        }
        this.writeRTCPIV(packet, this.srtcpIndex);
        packet.copy(output, 0, 0, packet.length);
        applyKeystream(this.rtcpCipher, this.iv, output.subarray(RTCP_HEADER_LENGTH, packet.length), this.counters);
        output.writeUInt32BE((SRTCP_E_FLAG | this.srtcpIndex) >>> 0, packet.length);
        const authenticated = packet.length + SRTCP_INDEX_LENGTH;
        SRTPContext.tag(this.rtcpInner, this.rtcpOuter, output.subarray(0, authenticated)).copy(output, authenticated, 0, TAG_LENGTH);
        this.srtcpIndex = (this.srtcpIndex + 1) % SRTCP_INDEX_RANGE;
        return length;
    }
    /**
     * Unprotects an SRTP packet into `output` (RFC 3711 3.3 and 3.3.2): the rollover counter is estimated from the highest index accepted, an index the replay
     * window has seen or one 64 or more behind the highest accepted is refused, the tag is checked over the packet and that counter, and the payload past the
     * header is decrypted, after which the index advances. A refused packet advances nothing. The output may be the packet's own buffer, which then holds the
     * RTP packet in place with the tag behind it, because the tag is read before the keystream runs.
     * @param packet - The SRTP packet.
     * @param output - The buffer the RTP packet is written to, at least as long as the packet less its ten-octet tag, the packet's own buffer among them.
     * @returns The RTP packet's length, or `undefined` for a packet too short to carry the header it announces and a tag, one whose RTP packet is longer than
     * 1500 octets, one whose tag fails, or a replay.
     */
    unprotect(packet, output) {
        this.assertLive();
        if (packet.length < RTP_HEADER_LENGTH + TAG_LENGTH) {
            return undefined;
        }
        const length = packet.length - TAG_LENGTH;
        const headerLength = rtpHeaderLength(packet.subarray(0, length));
        if (headerLength === undefined || length > PLAIN_PACKET_LIMIT) {
            return undefined;
        }
        if (output.length < length) {
            throw new RangeError(`The RTP output holds ${counted(output.length, 'octet')}, but the packet needs ${length}.`);
        }
        const sequence = packet.readUInt16BE(2);
        const roc = this.estimateRolloverCounter(sequence);
        const index = roc * SEQUENCE_RANGE + sequence;
        if (!this.rtpWindow.unseen(index)) {
            return undefined;
        }
        this.writeRTPIV(packet, roc);
        const digest = SRTPContext.tag(this.rtpInner, this.rtpOuter, packet.subarray(0, length), this.roc);
        if (!crypto.timingSafeEqual(digest.subarray(0, TAG_LENGTH), packet.subarray(length))) {
            return undefined;
        }
        packet.copy(output, 0, 0, length);
        applyKeystream(this.rtpCipher, this.iv, output.subarray(headerLength, length), this.counters);
        this.advance(sequence, roc);
        this.rtpWindow.accept(index);
        return length;
    }
    /**
     * Unprotects an SRTCP packet into `output` (RFC 3711 3.4 and 3.3.2): the tag is checked over the packet and its E flag and index, an index the replay
     * window has seen or one 64 or more behind the highest accepted is refused, and the packet is decrypted after its first eight octets when its E flag is
     * set and copied as it is when the flag is clear. A refused packet advances nothing.
     * @param packet - The SRTCP packet, a compound packet included.
     * @param output - The buffer the RTCP packet is written to, at least as long as the packet less its fourteen trailing octets.
     * @returns The RTCP packet's length, or `undefined` for a packet too short to carry a header, an index and a tag, one whose RTCP packet is longer than
     * 1500 octets, one whose tag fails, or a replay.
     */
    unprotectRTCP(packet, output) {
        this.assertLive();
        if (packet.length < RTCP_HEADER_LENGTH + SRTCP_INDEX_LENGTH + TAG_LENGTH) {
            return undefined;
        }
        const length = packet.length - SRTCP_INDEX_LENGTH - TAG_LENGTH;
        if (length > PLAIN_PACKET_LIMIT) {
            return undefined;
        }
        if (output.length < length) {
            throw new RangeError(`The RTCP output holds ${counted(output.length, 'octet')}, but the packet needs ${length}.`);
        }
        const trailer = packet.readUInt32BE(length);
        const index = trailer % SRTCP_INDEX_RANGE;
        if (!this.rtcpWindow.unseen(index)) {
            return undefined;
        }
        const digest = SRTPContext.tag(this.rtcpInner, this.rtcpOuter, packet.subarray(0, length + SRTCP_INDEX_LENGTH));
        if (!crypto.timingSafeEqual(digest.subarray(0, TAG_LENGTH), packet.subarray(length + SRTCP_INDEX_LENGTH))) {
            return undefined;
        }
        packet.copy(output, 0, 0, length);
        if (trailer >= SRTCP_E_FLAG) {
            this.writeRTCPIV(packet, index);
            applyKeystream(this.rtcpCipher, this.iv, output.subarray(RTCP_HEADER_LENGTH, length), this.counters);
        }
        this.rtcpWindow.accept(index);
        return length;
    }
    /**
     * Zeroes every key, salt, work buffer and replay window the context holds, after which the packet methods throw a `ReferenceError`; a second call does
     * nothing. Each keystream cipher keeps its key inside node:crypto until it is collected, which no call here can reach.
     */
    [Symbol.dispose]() {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        for (const buffer of [
            this.rtpInner,
            this.rtpOuter,
            this.rtpSalt,
            this.rtcpInner,
            this.rtcpOuter,
            this.rtcpSalt,
            this.iv,
            this.counters,
            this.roc,
        ]) {
            buffer.fill(0);
        }
        this.rtpWindow[Symbol.dispose]();
        this.rtcpWindow[Symbol.dispose]();
    }
    // The keystream cipher of a derived encryption key, which is zeroed once node:crypto holds its copy: the context keeps no copy of its own.
    static cipherOf(key) {
        const cipher = createKeystreamCipher(key);
        key.fill(0);
        return cipher;
    }
    // A tag work buffer (RFC 2104): the authentication key, zero-padded to one SHA-1 block, XOR the pad, with room behind the block for what the hash covers next.
    static padded(key, pad, room) {
        const buffer = Buffer.alloc(SHA1_BLOCK_LENGTH + room);
        buffer.fill(pad, 0, SHA1_BLOCK_LENGTH);
        for (let octet = 0; octet < key.length; octet++) {
            buffer[octet] ^= key[octet];
        }
        return buffer;
    }
    /* The HMAC-SHA1 digest whose first ten octets are a tag, over the message and, for RTP, the ROC after it, as two one-shot hashes over a stream's work
     * buffers: the message goes in behind the inner pad and is hashed, and that digest goes in behind the outer pad and is hashed in turn. No Hmac object is
     * created per packet. Each caller keeps its message within TAG_MESSAGE_LIMIT, which means every copy here is whole. The two digests are node:crypto's.
     */
    static tag(inner, outer, message, roc) {
        let end = SHA1_BLOCK_LENGTH + message.copy(inner, SHA1_BLOCK_LENGTH);
        if (roc) {
            end += roc.copy(inner, end);
        }
        crypto.hash('sha1', inner.subarray(0, end), 'buffer').copy(outer, SHA1_BLOCK_LENGTH);
        return crypto.hash('sha1', outer, 'buffer');
    }
    /* The packet's rollover counter by RFC 3711 3.3.1: a sequence number more than half the range behind the highest one protected belongs to the next ROC
     * when the highest sits in the range's upper half, and one more than half ahead belongs to the previous ROC when it sits in the lower half. A wrap
     * and a reordering across it each keep their index. The counter is a 32-bit value, and the previous ROC of ROC zero wraps to its top.
     */
    estimateRolloverCounter(sequence) {
        const highest = this.highestSequence;
        if (highest === undefined) {
            return this.rolloverCounter;
        }
        if (highest < SEQUENCE_HALF) {
            return sequence - highest > SEQUENCE_HALF
                ? (this.rolloverCounter + ROC_RANGE - 1) % ROC_RANGE
                : this.rolloverCounter;
        }
        return highest - SEQUENCE_HALF > sequence
            ? (this.rolloverCounter + 1) % ROC_RANGE
            : this.rolloverCounter;
    }
    // Advances the context's RTP index, as RFC 3711 3.3.1 updates it: a packet of the next ROC, or of this ROC beyond the highest sequence number, moves it,
    // and a reordered packet leaves the state where it was. Protect advances it for every packet, and unprotect only for one whose tag holds.
    advance(sequence, roc) {
        const highest = this.highestSequence;
        if (highest === undefined || roc === (this.rolloverCounter + 1) % ROC_RANGE || (roc === this.rolloverCounter && sequence > highest)) {
            this.highestSequence = sequence;
            this.rolloverCounter = roc;
        }
    }
    /* The RTP IV, (salt x 2^16) XOR (SSRC x 2^64) XOR (index x 2^16): the SSRC lands in octets 4 to 7 and the index, the ROC then the sequence number, in
     * octets 8 to 13, the last two octets staying zero for the block count. The ROC word it writes is the one the packet's tag then covers.
     */
    writeRTPIV(packet, roc) {
        this.rtpSalt.copy(this.iv, 0);
        this.iv.writeUInt16BE(0, SESSION_SALT_LENGTH);
        for (let octet = 0; octet < 4; octet++) {
            this.iv[4 + octet] ^= packet[8 + octet];
        }
        this.roc.writeUInt32BE(roc, 0);
        for (let octet = 0; octet < 4; octet++) {
            this.iv[8 + octet] ^= this.roc[octet];
        }
        this.iv[12] ^= packet[2];
        this.iv[13] ^= packet[3];
    }
    // The SRTCP IV takes the SRTCP index where the RTP IV takes the packet index, and the index lands in octets 10 to 13 beside the sender's SSRC in 4 to 7.
    writeRTCPIV(packet, index) {
        this.rtcpSalt.copy(this.iv, 0);
        this.iv.writeUInt16BE(0, SESSION_SALT_LENGTH);
        for (let octet = 0; octet < 4; octet++) {
            this.iv[4 + octet] ^= packet[4 + octet];
        }
        this.roc.writeUInt32BE(index, 0);
        for (let octet = 0; octet < 4; octet++) {
            this.iv[10 + octet] ^= this.roc[octet];
        }
    }
    assertLive() {
        if (this.disposed) {
            throw new ReferenceError('The SRTP context has been disposed.');
        }
    }
}
//# sourceMappingURL=SRTPContext.js.map