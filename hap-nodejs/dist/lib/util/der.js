import { Buffer } from 'node:buffer';
/* X.690 DER writing for the grammar a fixed-shape certificate signing request needs, and writing only: the certificates the recording path receives are
 * parsed by crypto.X509Certificate, never here. Each function answers one whole element, its identifier, length and contents. A structure is built by
 * passing elements to the constructed forms. An INTEGER is taken as a bigint, and no value loses precision on its way to the wire.
 */
// The identifier octets of the universal types the grammar uses, and the base of a constructed context-specific element.
const INTEGER = 0x02;
const BIT_STRING = 0x03;
const OBJECT_IDENTIFIER = 0x06;
const UTF8_STRING = 0x0C;
const SEQUENCE = 0x30;
const SET = 0x31;
const CONTEXT_CONSTRUCTED = 0xA0;
// The highest tag number a single identifier octet carries, X.690 8.1.2.
const LAST_LOW_TAG_NUMBER = 30;
// An arc is a decimal number with no sign, space, prefix or leading zero, because BigInt reads '', ' 7 ', '0x10' and '-5' without complaint.
const ARC = /^(?:0|[1-9]\d*)$/;
// The fewest big-endian octets holding a non-negative integer, one zero octet for zero.
function unsignedOctets(value) {
    const hex = value.toString(16);
    return Buffer.from(hex.padStart(hex.length + (hex.length % 2), '0'), 'hex');
}
// The length octets of X.690 8.1.3: the short form below 0x80, otherwise 0x80 plus the count of the length's own fewest big-endian octets, then those octets.
function lengthOctets(length) {
    if (length < 0x80) {
        return Buffer.from([length]);
    }
    const octets = unsignedOctets(BigInt(length));
    return Buffer.from([0x80 | octets.length, ...octets]);
}
function element(identifier, contents) {
    return Buffer.concat([
        Buffer.from([identifier]),
        lengthOctets(contents.length),
        contents,
    ]);
}
// One subidentifier in base 128, most significant group first, every octet but the last carrying the continuation bit, X.690 8.19.2. The groups are
// read from the least significant up: the first one read is the last octet and the only one without the bit, and zero still writes one octet.
function subidentifierOctets(value) {
    const octets = [];
    for (let rest = value, continuation = 0; octets.length === 0 || rest > 0n; rest >>= 7n, continuation = 0x80) {
        octets.unshift(Number(rest & 0x7fn) | continuation);
    }
    return octets;
}
/**
 * A SEQUENCE of the elements, in the order given.
 * @param elements - The whole elements the sequence holds.
 * @returns The SEQUENCE element.
 */
export function sequence(...elements) {
    return element(SEQUENCE, Buffer.concat(elements));
}
/**
 * A SET OF the elements, sorted by their encodings as X.690 11.6 requires of DER.
 * @param elements - The whole elements the set holds.
 * @returns The SET element.
 */
export function set(...elements) {
    return element(SET, Buffer.concat(elements.toSorted(Buffer.compare)));
}
/**
 * A non-negative INTEGER in the fewest octets, a leading zero octet keeping it positive when its high bit is set.
 * @param value - The integer.
 * @returns The INTEGER element.
 */
export function integer(value) {
    if (value < 0n) {
        throw new RangeError(`A DER INTEGER is written only for a non-negative value, got ${value}.`);
    }
    const octets = unsignedOctets(value);
    return element(INTEGER, (octets[0] & 0x80) === 0
        ? octets
        : Buffer.from([0, ...octets]));
}
/**
 * A BIT STRING of whole octets: its unused-bits octet is zero.
 * @param bytes - The string's octets.
 * @returns The BIT STRING element.
 */
export function bitString(bytes) {
    return element(BIT_STRING, Buffer.concat([
        Buffer.from([0]),
        bytes,
    ]));
}
/**
 * An OBJECT IDENTIFIER from its dotted form, its first two arcs combined as 40 times the first plus the second, X.690 8.19.4.
 * @param dotted - The identifier's arcs joined by dots.
 * @returns The OBJECT IDENTIFIER element.
 */
export function objectIdentifier(dotted) {
    const texts = dotted.split('.');
    if (texts.length < 2) {
        throw new RangeError(`An object identifier needs at least two arcs, got '${dotted}'.`);
    }
    if (!texts.every(text => ARC.test(text))) {
        throw new RangeError(`Every arc of an object identifier must be a decimal number, got '${dotted}'.`);
    }
    const [first, second, ...rest] = texts.map(text => BigInt(text));
    if (first > 2n) {
        throw new RangeError(`The first arc of an object identifier must be 0, 1 or 2, got '${dotted}'.`);
    }
    if (first < 2n && second > 39n) {
        throw new RangeError(`The second arc of an object identifier under a first arc of 0 or 1 must be at most 39, got '${dotted}'.`);
    }
    return element(OBJECT_IDENTIFIER, Buffer.from([40n * first + second, ...rest].flatMap(subidentifierOctets)));
}
/**
 * A UTF8String.
 * @param text - The string.
 * @returns The UTF8String element.
 */
export function utf8String(text) {
    return element(UTF8_STRING, Buffer.from(text, 'utf8'));
}
/**
 * A constructed context-specific element, which an empty list of elements leaves empty.
 * @param tagNumber - The tag number, written in the identifier octet itself.
 * @param elements - The whole elements it holds.
 * @returns The context-specific element.
 */
export function context(tagNumber, ...elements) {
    if (!Number.isInteger(tagNumber) || tagNumber < 0 || tagNumber > LAST_LOW_TAG_NUMBER) {
        throw new RangeError(`A context-specific tag number must be an integer from 0 to ${LAST_LOW_TAG_NUMBER}, got ${tagNumber}.`);
    }
    return element(CONTEXT_CONSTRUCTED | tagNumber, Buffer.concat(elements));
}
//# sourceMappingURL=der.js.map