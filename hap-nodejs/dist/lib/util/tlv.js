import assert from 'node:assert';
import { Buffer } from 'node:buffer';
import * as hapCrypto from '../util/hapCrypto.js';
/**
 * Type Length Value encoding/decoding, used by HAP as a wire format.
 * https://en.wikipedia.org/wiki/Type-length-value
 */
const EMPTY_TLV_TYPE = 0x00; // an empty tlv with id 0 is usually used as delimiter for tlv lists
/**
 * @group TLV8
 */
export function encode(type, data, ...args) {
    const encodedTLVBuffers = [];
    // coerce data to Buffer if needed
    if (typeof data === 'number') {
        data = Buffer.from([data]);
    }
    else if (typeof data === 'string') {
        data = Buffer.from(data);
    }
    if (Array.isArray(data)) {
        let first = true;
        for (const entry of data) {
            if (!first) {
                encodedTLVBuffers.push(Buffer.from([EMPTY_TLV_TYPE, 0])); // push delimiter
            }
            first = false;
            encodedTLVBuffers.push(encode(type, entry));
        }
        if (first) { // we have a zero length array!
            encodedTLVBuffers.push(Buffer.from([type, 0]));
        }
    }
    else if (data.length <= 255) {
        encodedTLVBuffers.push(Buffer.concat([
            Buffer.from([type, data.length]),
            data,
        ]));
    }
    else { // otherwise it doesn't fit into one tlv entry, thus we push multiple
        let leftBytes = data.length;
        let currentIndex = 0;
        for (; leftBytes > 0;) {
            if (leftBytes >= 255) {
                encodedTLVBuffers.push(Buffer.concat([
                    Buffer.from([type, 0xFF]),
                    data.subarray(currentIndex, currentIndex + 255),
                ]));
                leftBytes -= 255;
                currentIndex += 255;
            }
            else {
                encodedTLVBuffers.push(Buffer.concat([
                    Buffer.from([type, leftBytes]),
                    data.subarray(currentIndex),
                ]));
                leftBytes -= leftBytes;
            }
        }
    }
    // do we have more arguments to encode?
    if (args.length >= 2) {
        // chop off the first two arguments which we already processed, and process the rest recursively
        const [nextType, nextData, ...nextArgs] = args;
        if (typeof nextType !== 'number') {
            throw new TypeError(`A TLV type must be a number, got ${typeof nextType}`);
        }
        const remainingTLVBuffer = encode(nextType, nextData, ...nextArgs);
        // append the remaining encoded arguments directly to the buffer
        encodedTLVBuffers.push(remainingTLVBuffer);
    }
    return Buffer.concat(encodedTLVBuffers);
}
/**
 * This method is the legacy way of decoding tlv data.
 * It will not properly decode multiple lists of the same id.
 * Should the decoder encounter multiple instances of the same id, it will just concatenate the buffer data.
 *
 * @param buffer - TLV8 data
 *
 * Note: Please use {@link decodeWithLists} which properly decodes list elements.
 *
 * @group TLV8
 */
export function decode(buffer) {
    assert(buffer instanceof Buffer, 'Illegal argument. tlv.decode() expects Buffer type!');
    const objects = {};
    let leftLength = buffer.length;
    let currentIndex = 0;
    for (; leftLength > 0;) {
        if (leftLength < 2) {
            throw new Error('TLV decode failure: incomplete type/length header');
        }
        const type = buffer[currentIndex];
        const length = buffer[currentIndex + 1];
        currentIndex += 2;
        leftLength -= 2;
        if (length > leftLength) {
            throw new Error(`TLV decode failure: declared length ${length} exceeds remaining buffer ${leftLength}`);
        }
        const data = buffer.subarray(currentIndex, currentIndex + length);
        if (objects[type]) {
            objects[type] = Buffer.concat([objects[type], data]);
        }
        else {
            objects[type] = data;
        }
        currentIndex += length;
        leftLength -= length;
    }
    return objects;
}
/**
 * Decode a buffer coding TLV8 encoded entries.
 *
 * This method decodes multiple entries split by a TLV delimiter properly into Buffer arrays.
 * It properly reassembles tlv entries if they were split across multiple entries due to exceeding the max tlv entry size of 255 bytes.
 * @param buffer - The Buffer containing TLV8 encoded data.
 *
 * @group TLV8
 */
export function decodeWithLists(buffer) {
    const result = {};
    let leftBytes = buffer.length;
    let readIndex = 0;
    let lastType = -1;
    let lastLength = -1;
    let lastItemWasDelimiter = false;
    for (; leftBytes > 0;) {
        if (leftBytes < 2) {
            throw new Error('TLV decode failure: incomplete type/length header');
        }
        const type = buffer.readUInt8(readIndex++);
        const length = buffer.readUInt8(readIndex++);
        leftBytes -= 2;
        if (length > leftBytes) {
            throw new Error(`TLV decode failure: declared length ${length} exceeds remaining buffer ${leftBytes}`);
        }
        const data = buffer.subarray(readIndex, readIndex + length);
        readIndex += length;
        leftBytes -= length;
        if (type === 0 && length === 0) {
            lastItemWasDelimiter = true;
            continue;
        }
        const existing = result[type];
        if (existing) { // there is already an item with the same type
            if (lastItemWasDelimiter && lastType === type) { // list of tlv types
                if (Array.isArray(existing)) {
                    existing.push(data);
                }
                else {
                    result[type] = [existing, data];
                }
            }
            else if (lastType === type && lastLength === 255) { // tlv data got split into multiple entries as length exceeded 255
                if (Array.isArray(existing)) {
                    // append to the last data blob in the array
                    const last = existing[existing.length - 1];
                    existing[existing.length - 1] = Buffer.concat([last, data]);
                }
                else {
                    result[type] = Buffer.concat([existing, data]);
                }
            }
            else {
                throw new Error(`Found duplicated tlv entry with type ${type} and length ${length} `
                    + `(lastItemWasDelimiter: ${lastItemWasDelimiter}, lastType: ${lastType}, lastLength: ${lastLength})`);
            }
        }
        else {
            result[type] = data;
        }
        lastType = type;
        lastLength = length;
        lastItemWasDelimiter = false;
    }
    return result;
}
/**
 * This method can be used to parse a TLV8 encoded list that was concatenated.
 *
 * If you are thinking about using this method, try to refactor the code to use {@link decodeWithLists} instead of {@link decode}.
 * The single reason of this method's existence are the shortcomings of {@link decode}, as it concatenates multiple tlv8 list entries
 * into a single Buffer.
 * This method can be used to undo that, by specifying the concatenated buffer and the tlv id of the element that should
 * mark the beginning of a new tlv8 list entry.
 *
 * @param data - The concatenated tlv8 list entries (probably output of {@link decode}).
 * @param entryStartId - The tlv id that marks the beginning of a new tlv8 entry.
 *
 * @group TLV8
 */
export function decodeList(data, entryStartId) {
    const objectsList = [];
    let leftLength = data.length;
    let currentIndex = 0;
    let objects;
    for (; leftLength > 0;) {
        if (leftLength < 2) {
            throw new Error('TLV decode failure: incomplete type/length header');
        }
        const type = data[currentIndex]; // T
        const length = data[currentIndex + 1]; // L
        if (length > leftLength - 2) {
            throw new Error(`TLV decode failure: declared length ${length} exceeds remaining buffer ${leftLength - 2}`);
        }
        const value = data.subarray(currentIndex + 2, currentIndex + 2 + length); // V
        if (type === entryStartId) { // we got the start of a new entry
            if (objects !== undefined) { // save the previous entry
                objectsList.push(objects);
            }
            objects = {};
        }
        if (objects === undefined) {
            throw new Error('Error parsing tlv list: Encountered uninitialized storage object');
        }
        if (objects[type]) { // append to buffer if we have already data for this type
            objects[type] = Buffer.concat([objects[type], value]);
        }
        else {
            objects[type] = value;
        }
        currentIndex += 2 + length;
        leftLength -= 2 + length;
    }
    // push last entry
    if (objects !== undefined) {
        objectsList.push(objects);
    }
    return objectsList;
}
/**
 * @group TLV8
 */
export function readUInt64LE(buffer, offset = 0) {
    const low = buffer.readUInt32LE(offset);
    // javascript doesn't allow shifting by 32(?), therefore we multiply here
    return buffer.readUInt32LE(offset + 4) * 0x100000000 + low;
}
/**
 * Reads an unsigned 64-bit little-endian integer as a bigint, exact across the whole uint64 range.
 * New code reads 64-bit values through this rather than {@link readUInt64LE}, whose number result loses precision above 2^53.
 * @param buffer - The buffer to read from.
 * @param offset - The byte offset the integer starts at.
 * @returns The integer.
 * @group TLV8
 */
export function readBigUInt64LE(buffer, offset = 0) {
    return buffer.readBigUInt64LE(offset);
}
/**
 * Writes an unsigned 64-bit little-endian integer from a bigint, exact across the whole uint64 range.
 * A value outside the uint64 range throws the RangeError of the underlying `Buffer` write.
 * @param value - The integer to write.
 * @returns A new eight-byte buffer.
 * @group TLV8
 */
export function writeBigUInt64LE(value) {
    const buffer = Buffer.alloc(8);
    buffer.writeBigUInt64LE(value, 0);
    return buffer;
}
/**
 * `writeUint32LE`
 * @group TLV8
 */
export function writeUInt32(value) {
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32LE(value, 0);
    return buffer;
}
/**
 * `readUInt32LE`
 * @group TLV8
 */
export function readUInt32(buffer) {
    return buffer.readUInt32LE(0);
}
/**
 * @group TLV8
 */
export function writeFloat32LE(value) {
    const buffer = Buffer.alloc(4);
    buffer.writeFloatLE(value, 0);
    return buffer;
}
/**
 * `writeUInt16LE`
 * @group TLV8
 */
export function writeUInt16(value) {
    const buffer = Buffer.alloc(2);
    buffer.writeUInt16LE(value, 0);
    return buffer;
}
/**
 * `readUInt16LE`
 * @group TLV8
 */
export function readUInt16(buffer) {
    return buffer.readUInt16LE(0);
}
/**
 * Reads variable size unsigned integer {@link writeVariableUIntLE}.
 * @param buffer - The buffer to read from. It must have exactly the size of the given integer.
 * @group TLV8
 */
export function readVariableUIntLE(buffer) {
    switch (buffer.length) {
        case 1:
            return buffer.readUInt8(0);
        case 2:
            return buffer.readUInt16LE(0);
        case 4:
            return buffer.readUInt32LE(0);
        case 8:
            return readUInt64LE(buffer, 0);
        default:
            throw new Error(`Can't read uint LE with length ${buffer.length}`);
    }
}
/**
 * Writes variable size unsigned integer.
 * Either:
 * - `UInt8`
 * - `UInt16LE`
 * - `UInt32LE`
 * - `UInt64LE`
 * @param number
 * @group TLV8
 */
export function writeVariableUIntLE(number) {
    assert(number >= 0, 'Can\'t encode a negative integer as unsigned integer');
    if (number <= 255) {
        const buffer = Buffer.alloc(1);
        buffer.writeUInt8(number, 0);
        return buffer;
    }
    else if (number <= 65535) {
        return writeUInt16(number);
    }
    else if (number <= 4294967295) {
        return writeUInt32(number);
    }
    else {
        const buffer = Buffer.alloc(8);
        hapCrypto.writeUInt64LE(number, buffer, 0);
        return buffer;
    }
}
/**
 * Reads a variable size unsigned integer as a bigint, the counterpart of {@link writeVariableBigUIntLE}.
 * @param buffer - The buffer to read from. Its length is the integer's width, one of those {@link writeVariableBigUIntLE} writes.
 * @returns The integer.
 * @group TLV8
 */
export function readVariableBigUIntLE(buffer) {
    switch (buffer.length) {
        case 1:
            return BigInt(buffer.readUInt8(0));
        case 2:
            return BigInt(buffer.readUInt16LE(0));
        case 4:
            return BigInt(buffer.readUInt32LE(0));
        case 8:
            return buffer.readBigUInt64LE(0);
        default:
            throw new Error(`Can't read uint LE with length ${buffer.length}`);
    }
}
/**
 * Writes a bigint as a variable size unsigned integer in the fewest bytes that hold it: 1, 2, 4 or 8.
 * @param value - The integer to write. A negative value fails an assertion, and a value past the uint64 range throws a RangeError.
 * @returns A new buffer of the chosen size.
 * @group TLV8
 */
export function writeVariableBigUIntLE(value) {
    assert(value >= 0n, 'Can\'t encode a negative integer as unsigned integer');
    if (value <= 0xffn) {
        const buffer = Buffer.alloc(1);
        buffer.writeUInt8(Number(value), 0);
        return buffer;
    }
    else if (value <= 0xffffn) {
        return writeUInt16(Number(value));
    }
    else if (value <= 0xffffffffn) {
        return writeUInt32(Number(value));
    }
    else {
        return writeBigUInt64LE(value);
    }
}
//# sourceMappingURL=tlv.js.map