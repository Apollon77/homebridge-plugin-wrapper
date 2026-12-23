import assert from 'node:assert';
import { Buffer } from 'node:buffer';
import createDebug from 'debug';
import * as hapCrypto from '../util/hapCrypto.js';
import * as uuid from '../util/uuid.js';
// welcome to hell :)
// in this file lies madness and frustration. and it's not only about HDS. Also, JavaScript is hell
const debug = createDebug('HAP-NodeJS:DataStream:Parser');
class Magics {
    static TERMINATOR = { type: 'terminator' };
}
/**
 * @group HomeKit Data Streams (HDS)
 */
export class ValueWrapper {
    value;
    constructor(value) {
        this.value = value;
    }
    equals(obj) {
        return this.constructor.name === obj.constructor.name && obj.value === this.value;
    }
}
/**
 * @group HomeKit Data Streams (HDS)
 */
export class Int8 extends ValueWrapper {
}
/**
 * @group HomeKit Data Streams (HDS)
 */
export class Int16 extends ValueWrapper {
}
/**
 * @group HomeKit Data Streams (HDS)
 */
export class Int32 extends ValueWrapper {
}
/**
 * @group HomeKit Data Streams (HDS)
 */
export class Int64 extends ValueWrapper {
}
/**
 * @group HomeKit Data Streams (HDS)
 */
export class Float32 extends ValueWrapper {
}
/**
 * @group HomeKit Data Streams (HDS)
 */
export class Float64 extends ValueWrapper {
}
/**
 * @group HomeKit Data Streams (HDS)
 */
export class SecondsSince2001 extends ValueWrapper {
}
/**
 * @group HomeKit Data Streams (HDS)
 */
export class UUID extends ValueWrapper {
    constructor(value) {
        assert(uuid.isValid(value), 'invalid uuid format');
        super(value);
    }
}
/**
 * @group HomeKit Data Streams (HDS)
 */
export var DataFormatTags;
(function (DataFormatTags) {
    DataFormatTags[DataFormatTags["INVALID"] = 0] = "INVALID";
    DataFormatTags[DataFormatTags["TRUE"] = 1] = "TRUE";
    DataFormatTags[DataFormatTags["FALSE"] = 2] = "FALSE";
    DataFormatTags[DataFormatTags["TERMINATOR"] = 3] = "TERMINATOR";
    DataFormatTags[DataFormatTags["NULL"] = 4] = "NULL";
    DataFormatTags[DataFormatTags["UUID"] = 5] = "UUID";
    DataFormatTags[DataFormatTags["DATE"] = 6] = "DATE";
    DataFormatTags[DataFormatTags["INTEGER_MINUS_ONE"] = 7] = "INTEGER_MINUS_ONE";
    DataFormatTags[DataFormatTags["INTEGER_RANGE_START_0"] = 8] = "INTEGER_RANGE_START_0";
    DataFormatTags[DataFormatTags["INTEGER_RANGE_STOP_39"] = 47] = "INTEGER_RANGE_STOP_39";
    DataFormatTags[DataFormatTags["INT8"] = 48] = "INT8";
    DataFormatTags[DataFormatTags["INT16LE"] = 49] = "INT16LE";
    DataFormatTags[DataFormatTags["INT32LE"] = 50] = "INT32LE";
    DataFormatTags[DataFormatTags["INT64LE"] = 51] = "INT64LE";
    DataFormatTags[DataFormatTags["FLOAT32LE"] = 53] = "FLOAT32LE";
    DataFormatTags[DataFormatTags["FLOAT64LE"] = 54] = "FLOAT64LE";
    DataFormatTags[DataFormatTags["UTF8_LENGTH_START"] = 64] = "UTF8_LENGTH_START";
    DataFormatTags[DataFormatTags["UTF8_LENGTH_STOP"] = 96] = "UTF8_LENGTH_STOP";
    DataFormatTags[DataFormatTags["UTF8_LENGTH8"] = 97] = "UTF8_LENGTH8";
    DataFormatTags[DataFormatTags["UTF8_LENGTH16LE"] = 98] = "UTF8_LENGTH16LE";
    DataFormatTags[DataFormatTags["UTF8_LENGTH32LE"] = 99] = "UTF8_LENGTH32LE";
    DataFormatTags[DataFormatTags["UTF8_LENGTH64LE"] = 100] = "UTF8_LENGTH64LE";
    DataFormatTags[DataFormatTags["UTF8_NULL_TERMINATED"] = 111] = "UTF8_NULL_TERMINATED";
    DataFormatTags[DataFormatTags["DATA_LENGTH_START"] = 112] = "DATA_LENGTH_START";
    DataFormatTags[DataFormatTags["DATA_LENGTH_STOP"] = 144] = "DATA_LENGTH_STOP";
    DataFormatTags[DataFormatTags["DATA_LENGTH8"] = 145] = "DATA_LENGTH8";
    DataFormatTags[DataFormatTags["DATA_LENGTH16LE"] = 146] = "DATA_LENGTH16LE";
    DataFormatTags[DataFormatTags["DATA_LENGTH32LE"] = 147] = "DATA_LENGTH32LE";
    DataFormatTags[DataFormatTags["DATA_LENGTH64LE"] = 148] = "DATA_LENGTH64LE";
    DataFormatTags[DataFormatTags["DATA_TERMINATED"] = 159] = "DATA_TERMINATED";
    DataFormatTags[DataFormatTags["COMPRESSION_START"] = 160] = "COMPRESSION_START";
    DataFormatTags[DataFormatTags["COMPRESSION_STOP"] = 207] = "COMPRESSION_STOP";
    DataFormatTags[DataFormatTags["ARRAY_LENGTH_START"] = 208] = "ARRAY_LENGTH_START";
    DataFormatTags[DataFormatTags["ARRAY_LENGTH_STOP"] = 222] = "ARRAY_LENGTH_STOP";
    DataFormatTags[DataFormatTags["ARRAY_TERMINATED"] = 223] = "ARRAY_TERMINATED";
    DataFormatTags[DataFormatTags["DICTIONARY_LENGTH_START"] = 224] = "DICTIONARY_LENGTH_START";
    DataFormatTags[DataFormatTags["DICTIONARY_LENGTH_STOP"] = 238] = "DICTIONARY_LENGTH_STOP";
    DataFormatTags[DataFormatTags["DICTIONARY_TERMINATED"] = 239] = "DICTIONARY_TERMINATED";
})(DataFormatTags || (DataFormatTags = {}));
/**
 * @group HomeKit Data Streams (HDS)
 */
export class DataStreamParser {
    /**
     * How many arrays and dictionaries may be nested into each other. A real message is only a few levels deep,
     * while a message made of nothing but array tags would otherwise use up the call stack.
     */
    static MAX_NESTING_DEPTH = 32;
    static decode(buffer) {
        return this.decodeValue(buffer, 0);
    }
    /**
     * Decodes the next value, which must not be a terminator.
     * @param buffer - The reader to take the value from.
     * @param depth - The number of arrays and dictionaries around this value.
     */
    static decodeValue(buffer, depth) {
        const value = this.decodeNext(buffer, depth);
        // a terminator only has a meaning where an array or a dictionary without a length looks for its end
        if (value === Magics.TERMINATOR) {
            throw new Error(`HDSDecoder: unexpected terminator tag on index ${buffer.readerIndex - 1}`);
        }
        return value;
    }
    /**
     * Decodes the next value. Unlike {@link decodeValue} it returns the terminator marker for a terminator tag.
     */
    static decodeNext(buffer, depth) {
        const tag = buffer.readTag();
        if (tag >= DataFormatTags.ARRAY_LENGTH_START && tag <= DataFormatTags.DICTIONARY_TERMINATED && depth >= this.MAX_NESTING_DEPTH) {
            throw new Error(`HDSDecoder: arrays and dictionaries are nested more than ${this.MAX_NESTING_DEPTH} levels deep on index ${buffer.readerIndex - 1}`);
        }
        if (tag === DataFormatTags.INVALID) {
            throw new Error(`HDSDecoder: zero tag detected on index ${buffer.readerIndex}`);
        }
        else if (tag === DataFormatTags.TRUE) {
            return buffer.readTrue();
        }
        else if (tag === DataFormatTags.FALSE) {
            return buffer.readFalse();
        }
        else if (tag === DataFormatTags.TERMINATOR) {
            return Magics.TERMINATOR;
        }
        else if (tag === DataFormatTags.NULL) {
            return null;
        }
        else if (tag === DataFormatTags.UUID) {
            return buffer.readUUID();
        }
        else if (tag === DataFormatTags.DATE) {
            return buffer.readSecondsSince2001_01_01();
        }
        else if (tag === DataFormatTags.INTEGER_MINUS_ONE) {
            return buffer.readNegOne();
        }
        else if (tag >= DataFormatTags.INTEGER_RANGE_START_0 && tag <= DataFormatTags.INTEGER_RANGE_STOP_39) {
            return buffer.readIntRange(tag); // integer values from 0-39
        }
        else if (tag === DataFormatTags.INT8) {
            return buffer.readInt8();
        }
        else if (tag === DataFormatTags.INT16LE) {
            return buffer.readInt16LE();
        }
        else if (tag === DataFormatTags.INT32LE) {
            return buffer.readInt32LE();
        }
        else if (tag === DataFormatTags.INT64LE) {
            return buffer.readInt64LE();
        }
        else if (tag === DataFormatTags.FLOAT32LE) {
            return buffer.readFloat32LE();
        }
        else if (tag === DataFormatTags.FLOAT64LE) {
            return buffer.readFloat64LE();
        }
        else if (tag >= DataFormatTags.UTF8_LENGTH_START && tag <= DataFormatTags.UTF8_LENGTH_STOP) {
            const length = tag - DataFormatTags.UTF8_LENGTH_START;
            if (length === 0) {
                return ''; // a one-byte value, which is never tracked for back-references (see DataStreamReader.trackData)
            }
            return buffer.readUTF8(length);
        }
        else if (tag === DataFormatTags.UTF8_LENGTH8) {
            return buffer.readUTF8_Length8();
        }
        else if (tag === DataFormatTags.UTF8_LENGTH16LE) {
            return buffer.readUTF8_Length16LE();
        }
        else if (tag === DataFormatTags.UTF8_LENGTH32LE) {
            return buffer.readUTF8_Length32LE();
        }
        else if (tag === DataFormatTags.UTF8_LENGTH64LE) {
            return buffer.readUTF8_Length64LE();
        }
        else if (tag === DataFormatTags.UTF8_NULL_TERMINATED) {
            return buffer.readUTF8_NULL_terminated();
        }
        else if (tag >= DataFormatTags.DATA_LENGTH_START && tag <= DataFormatTags.DATA_LENGTH_STOP) {
            const length = tag - DataFormatTags.DATA_LENGTH_START;
            if (length === 0) {
                return Buffer.alloc(0); // a one-byte value, which is never tracked for back-references (see DataStreamReader.trackData)
            }
            return buffer.readData(length);
        }
        else if (tag === DataFormatTags.DATA_LENGTH8) {
            return buffer.readData_Length8();
        }
        else if (tag === DataFormatTags.DATA_LENGTH16LE) {
            return buffer.readData_Length16LE();
        }
        else if (tag === DataFormatTags.DATA_LENGTH32LE) {
            return buffer.readData_Length32LE();
        }
        else if (tag === DataFormatTags.DATA_LENGTH64LE) {
            return buffer.readData_Length64LE();
        }
        else if (tag === DataFormatTags.DATA_TERMINATED) {
            return buffer.readData_terminated();
        }
        else if (tag >= DataFormatTags.COMPRESSION_START && tag <= DataFormatTags.COMPRESSION_STOP) {
            const index = tag - DataFormatTags.COMPRESSION_START;
            return buffer.decompressData(index);
        }
        else if (tag >= DataFormatTags.ARRAY_LENGTH_START && tag <= DataFormatTags.ARRAY_LENGTH_STOP) {
            const length = tag - DataFormatTags.ARRAY_LENGTH_START;
            const array = [];
            for (let i = 0; i < length; i++) {
                array.push(this.decodeValue(buffer, depth + 1));
            }
            return array;
        }
        else if (tag === DataFormatTags.ARRAY_TERMINATED) {
            const array = [];
            let element;
            // eslint-disable-next-line no-cond-assign
            while ((element = this.decodeNext(buffer, depth + 1)) !== Magics.TERMINATOR) {
                array.push(element);
            }
            return array;
        }
        else if (tag >= DataFormatTags.DICTIONARY_LENGTH_START && tag <= DataFormatTags.DICTIONARY_LENGTH_STOP) {
            const length = tag - DataFormatTags.DICTIONARY_LENGTH_START;
            const dictionary = {};
            for (let i = 0; i < length; i++) {
                const key = this.decodeValue(buffer, depth + 1);
                this.setDictionaryEntry(dictionary, key, this.decodeValue(buffer, depth + 1));
            }
            return dictionary;
        }
        else if (tag === DataFormatTags.DICTIONARY_TERMINATED) {
            const dictionary = {};
            let key;
            // eslint-disable-next-line no-cond-assign
            while ((key = this.decodeNext(buffer, depth + 1)) !== Magics.TERMINATOR) {
                this.setDictionaryEntry(dictionary, key, this.decodeValue(buffer, depth + 1));
            }
            return dictionary;
        }
        else {
            throw new Error(`HDSDecoder: encountered unknown tag on index ${buffer.readerIndex}: ${tag.toString(16)}`);
        }
    }
    /**
     * Stores a decoded entry as an own property of the dictionary.
     * A key is a string on the wire, as the writer only writes strings; anything else is named by its string form.
     */
    static setDictionaryEntry(dictionary, key, value) {
        // a plain assignment to the key `__proto__` would replace the prototype of the dictionary instead of storing the value
        Object.defineProperty(dictionary, String(key), {
            value,
            writable: true,
            enumerable: true,
            configurable: true,
        });
    }
    static encode(data, buffer) {
        if (data === undefined) {
            throw new Error('HDSEncoder: cannot encode undefined');
        }
        if (data === null) {
            buffer.writeTag(DataFormatTags.NULL);
            return;
        }
        switch (typeof data) {
            case 'boolean':
                if (data) {
                    buffer.writeTrue();
                }
                else {
                    buffer.writeFalse();
                }
                break;
            case 'number':
                if (Number.isInteger(data)) {
                    buffer.writeNumber(data);
                }
                else {
                    buffer.writeFloat64LE(new Float64(data));
                }
                break;
            case 'string':
                buffer.writeUTF8(data);
                break;
            case 'object':
                if (Array.isArray(data)) {
                    const length = data.length;
                    if (length <= 12) {
                        buffer.writeTag(DataFormatTags.ARRAY_LENGTH_START + length);
                    }
                    else {
                        buffer.writeTag(DataFormatTags.ARRAY_TERMINATED);
                    }
                    // An empty slot is walked as undefined, which the encoder refuses: a walk that skipped it would write fewer elements than the length it wrote.
                    for (const element of data) {
                        this.encode(element, buffer);
                    }
                    if (length > 12) {
                        buffer.writeTag(DataFormatTags.TERMINATOR);
                    }
                }
                else if (data instanceof ValueWrapper) {
                    if (data instanceof Int8) {
                        buffer.writeInt8(data);
                    }
                    else if (data instanceof Int16) {
                        buffer.writeInt16LE(data);
                    }
                    else if (data instanceof Int32) {
                        buffer.writeInt32LE(data);
                    }
                    else if (data instanceof Int64) {
                        buffer.writeInt64LE(data);
                    }
                    else if (data instanceof Float32) {
                        buffer.writeFloat32LE(data);
                    }
                    else if (data instanceof Float64) {
                        buffer.writeFloat64LE(data);
                    }
                    else if (data instanceof SecondsSince2001) {
                        buffer.writeSecondsSince2001_01_01(data);
                    }
                    else if (data instanceof UUID) {
                        buffer.writeUUID(data.value);
                    }
                    else {
                        throw new Error(`Unknown wrapped object 'ValueWrapper' of class ${data.constructor.name}`);
                    }
                }
                else if (data instanceof Buffer) {
                    buffer.writeData(data);
                }
                else { // object is treated as dictionary
                    const entries = Object.entries(data)
                        .filter(entry => entry[1] !== undefined); // explicitly setting undefined will result in an entry here
                    if (entries.length <= 14) {
                        buffer.writeTag(DataFormatTags.DICTIONARY_LENGTH_START + entries.length);
                    }
                    else {
                        buffer.writeTag(DataFormatTags.DICTIONARY_TERMINATED);
                    }
                    for (const entry of entries) {
                        this.encode(entry[0], buffer); // encode key
                        this.encode(entry[1], buffer); // encode value
                    }
                    if (entries.length > 14) {
                        buffer.writeTag(DataFormatTags.TERMINATOR);
                    }
                }
                break;
            default:
                throw new Error(`HDSEncoder: no idea how to encode value of type '${typeof data}': ${data}`);
        }
    }
}
/**
 * @group HomeKit Data Streams (HDS)
 */
export class DataStreamReader {
    data;
    readerIndex;
    trackedCompressedData = [];
    constructor(data) {
        this.data = data;
        this.readerIndex = 0;
    }
    finished() {
        if (this.readerIndex < this.data.length) {
            const remainingHex = this.data.subarray(this.readerIndex, this.data.length).toString('hex');
            debug('WARNING Finished reading HDS stream, but there are still %d bytes remaining: %s', this.data.length - this.readerIndex, remainingHex);
        }
    }
    decompressData(index) {
        if (index >= this.trackedCompressedData.length) {
            throw new Error(`HDSDecoder: Tried decompression of data for an index out of range (index ${index} and got ${this.trackedCompressedData.length} elements)`);
        }
        return this.trackedCompressedData[index];
    }
    /**
     * Remembers a decoded value, so a later back-reference tag (`0xA0 + index`) can point to it.
     *
     * Apple doesn't document this format (it is their OPACK encoding). The rule we follow comes from the
     * reverse-engineered implementation in pyatv (https://github.com/postlund/pyatv, `pyatv/support/opack.py`):
     * only values whose encoding is longer than one byte are tracked. Values encoded in the tag byte alone
     * (true, false, null, -1, the integers 0-39, the empty string and empty data) are never tracked.
     * The {@link DataStreamWriter} follows the same rule, so both agree on the index of every value.
     */
    trackData(data) {
        this.trackedCompressedData.push(data);
        return data;
    }
    ensureLength(bytes) {
        if (this.readerIndex + bytes > this.data.length) {
            const remaining = this.data.length - this.readerIndex;
            throw new Error(`HDSDecoder: End of data stream. Tried reading ${bytes} bytes however got only ${remaining} remaining!`);
        }
    }
    readTag() {
        this.ensureLength(1);
        return this.data.readUInt8(this.readerIndex++);
    }
    // the following values are encoded in the tag byte alone and are thus never tracked (see trackData)
    readTrue() {
        return true;
    }
    readFalse() {
        return false;
    }
    readNegOne() {
        return -1;
    }
    readIntRange(tag) {
        return tag - DataFormatTags.INTEGER_RANGE_START_0; // integer values from 0-39
    }
    readInt8() {
        this.ensureLength(1);
        return this.trackData(this.data.readInt8(this.readerIndex++));
    }
    readInt16LE() {
        this.ensureLength(2);
        const value = this.data.readInt16LE(this.readerIndex);
        this.readerIndex += 2;
        return this.trackData(value);
    }
    readInt32LE() {
        this.ensureLength(4);
        const value = this.data.readInt32LE(this.readerIndex);
        this.readerIndex += 4;
        return this.trackData(value);
    }
    readInt64LE() {
        this.ensureLength(8);
        const low = this.data.readInt32LE(this.readerIndex);
        let value = this.data.readInt32LE(this.readerIndex + 4) * 0x100000000 + low;
        if (low < 0) {
            value += 0x100000000;
        }
        this.readerIndex += 8;
        return this.trackData(value);
    }
    readFloat32LE() {
        this.ensureLength(4);
        const value = this.data.readFloatLE(this.readerIndex);
        this.readerIndex += 4;
        return this.trackData(value);
    }
    readFloat64LE() {
        this.ensureLength(8);
        const value = this.data.readDoubleLE(this.readerIndex);
        this.readerIndex += 8;
        return this.trackData(value);
    }
    readLength8() {
        this.ensureLength(1);
        return this.data.readUInt8(this.readerIndex++);
    }
    readLength16LE() {
        this.ensureLength(2);
        const value = this.data.readUInt16LE(this.readerIndex);
        this.readerIndex += 2;
        return value;
    }
    readLength32LE() {
        this.ensureLength(4);
        const value = this.data.readUInt32LE(this.readerIndex);
        this.readerIndex += 4;
        return value;
    }
    readLength64LE() {
        this.ensureLength(8);
        const low = this.data.readUInt32LE(this.readerIndex);
        const value = this.data.readUInt32LE(this.readerIndex + 4) * 0x100000000 + low;
        this.readerIndex += 8;
        return value;
    }
    readUTF8(length) {
        this.ensureLength(length);
        const value = this.data.toString('utf8', this.readerIndex, this.readerIndex + length);
        this.readerIndex += length;
        return this.trackData(value);
    }
    readUTF8_Length8() {
        const length = this.readLength8();
        return this.readUTF8(length);
    }
    readUTF8_Length16LE() {
        const length = this.readLength16LE();
        return this.readUTF8(length);
    }
    readUTF8_Length32LE() {
        const length = this.readLength32LE();
        return this.readUTF8(length);
    }
    readUTF8_Length64LE() {
        const length = this.readLength64LE();
        return this.readUTF8(length);
    }
    readUTF8_NULL_terminated() {
        let offset = this.readerIndex;
        let nextByte;
        for (;;) {
            nextByte = this.data[offset];
            if (nextByte === undefined) {
                throw new Error('HDSDecoder: Reached end of data stream while reading NUL terminated string!');
            }
            else if (nextByte === 0) {
                break;
            }
            else {
                offset++;
            }
        }
        const value = this.data.toString('utf8', this.readerIndex, offset);
        this.readerIndex = offset + 1;
        return this.trackData(value);
    }
    readData(length) {
        this.ensureLength(length);
        const value = this.data.subarray(this.readerIndex, this.readerIndex + length);
        this.readerIndex += length;
        return this.trackData(value);
    }
    readData_Length8() {
        const length = this.readLength8();
        return this.readData(length);
    }
    readData_Length16LE() {
        const length = this.readLength16LE();
        return this.readData(length);
    }
    readData_Length32LE() {
        const length = this.readLength32LE();
        return this.readData(length);
    }
    readData_Length64LE() {
        const length = this.readLength64LE();
        return this.readData(length);
    }
    readData_terminated() {
        let offset = this.readerIndex;
        let nextByte;
        for (;;) {
            nextByte = this.data[offset];
            if (nextByte === undefined) {
                throw new Error('HDSDecoder: Reached end of data stream while reading terminated data!');
            }
            else if (nextByte === DataFormatTags.TERMINATOR) {
                break;
            }
            else {
                offset++;
            }
        }
        const value = this.data.subarray(this.readerIndex, offset);
        this.readerIndex = offset + 1;
        return this.trackData(value);
    }
    readSecondsSince2001_01_01() {
        // second since 2001-01-01 00:00:00
        return this.readFloat64LE();
    }
    readUUID() {
        this.ensureLength(16);
        const value = uuid.unparse(this.data, this.readerIndex);
        this.readerIndex += 16;
        return this.trackData(value);
    }
}
class WrittenDataList {
    writtenData = [];
    push(data) {
        this.writtenData.push(data);
    }
    indexOf(data) {
        for (let i = 0; i < this.writtenData.length; i++) {
            const data0 = this.writtenData[i];
            if (data === data0) {
                return i;
            }
            if (data instanceof ValueWrapper && data0 instanceof ValueWrapper) {
                if (data.equals(data0)) {
                    return i;
                }
            }
        }
        return -1;
    }
}
/**
 * @group HomeKit Data Streams (HDS)
 */
export class DataStreamWriter {
    static chunkSize = 128; // seems to be a good default
    /**
     * Highest index which can be written as a single back-reference tag (`0xA0 + index`).
     * pyatv (see DataStreamReader.trackData) only uses 0xA0-0xC0 like this; 0xC1-0xC4 are followed by a longer index.
     */
    static maxDirectReferenceIndex = 0x20;
    data;
    writerIndex;
    writtenData = new WrittenDataList();
    constructor() {
        this.data = Buffer.alloc(DataStreamWriter.chunkSize);
        this.writerIndex = 0;
    }
    length() {
        return this.writerIndex; // since writerIndex points to the next FREE index it also represents the length
    }
    getData() {
        return this.data.subarray(0, this.writerIndex);
    }
    ensureLength(bytes) {
        const neededBytes = (this.writerIndex + bytes) - this.data.length;
        if (neededBytes > 0) {
            const chunks = Math.ceil(neededBytes / DataStreamWriter.chunkSize);
            // don't know if it's best for performance to immediately concatenate the buffers. That way it's
            // the easiest way to handle writing though.
            this.data = Buffer.concat([
                this.data,
                Buffer.alloc(chunks * DataStreamWriter.chunkSize),
            ]);
        }
    }
    compressDataIfPossible(data) {
        const index = this.writtenData.indexOf(data);
        if (index < 0) {
            // data is not present yet
            this.writtenData.push(data);
            return false;
        }
        else if (index <= DataStreamWriter.maxDirectReferenceIndex) {
            // data was already written and the index is in the applicable range => shorten the payload
            this.writeTag(DataFormatTags.COMPRESSION_START + index);
            return true;
        }
        return false;
    }
    writeTag(tag) {
        this.ensureLength(1);
        this.data.writeUInt8(tag, this.writerIndex++);
    }
    writeTrue() {
        this.writeTag(DataFormatTags.TRUE);
    }
    writeFalse() {
        this.writeTag(DataFormatTags.FALSE);
    }
    writeNumber(number) {
        if (number === -1) {
            this.writeTag(DataFormatTags.INTEGER_MINUS_ONE);
        }
        else if (number >= 0 && number <= 39) {
            this.writeTag(DataFormatTags.INTEGER_RANGE_START_0 + number);
        }
        else if (number >= -128 && number <= 127) {
            this.writeInt8(new Int8(number));
        }
        else if (number >= -32768 && number <= 32767) {
            this.writeInt16LE(new Int16(number));
        }
        else if (number >= -2147483648 && number <= 2147483647) {
            this.writeInt32LE(new Int32(number));
        }
        else if (number >= Number.MIN_SAFE_INTEGER && number <= Number.MAX_SAFE_INTEGER) { // a number can't hold a larger integer exactly
            this.writeInt64LE(new Int64(number));
        }
        else {
            throw new Error(`Tried writing unrepresentable number (${number})`);
        }
    }
    writeInt8(int8) {
        if (this.compressDataIfPossible(int8)) {
            return;
        }
        this.ensureLength(2);
        this.writeTag(DataFormatTags.INT8);
        this.data.writeInt8(int8.value, this.writerIndex++);
    }
    writeInt16LE(int16) {
        if (this.compressDataIfPossible(int16)) {
            return;
        }
        this.ensureLength(3);
        this.writeTag(DataFormatTags.INT16LE);
        this.data.writeInt16LE(int16.value, this.writerIndex);
        this.writerIndex += 2;
    }
    writeInt32LE(int32) {
        if (this.compressDataIfPossible(int32)) {
            return;
        }
        this.ensureLength(5);
        this.writeTag(DataFormatTags.INT32LE);
        this.data.writeInt32LE(int32.value, this.writerIndex);
        this.writerIndex += 4;
    }
    writeInt64LE(int64) {
        if (this.compressDataIfPossible(int64)) {
            return;
        }
        this.ensureLength(9);
        this.writeTag(DataFormatTags.INT64LE);
        this.data.writeBigInt64LE(BigInt(Math.trunc(int64.value)), this.writerIndex);
        this.writerIndex += 8;
    }
    writeFloat32LE(float32) {
        if (this.compressDataIfPossible(float32)) {
            return;
        }
        this.ensureLength(5);
        this.writeTag(DataFormatTags.FLOAT32LE);
        this.data.writeFloatLE(float32.value, this.writerIndex);
        this.writerIndex += 4;
    }
    writeFloat64LE(float64) {
        if (this.compressDataIfPossible(float64)) {
            return;
        }
        this.ensureLength(9);
        this.writeTag(DataFormatTags.FLOAT64LE);
        this.data.writeDoubleLE(float64.value, this.writerIndex);
        this.writerIndex += 8;
    }
    writeLength8(length) {
        this.ensureLength(1);
        this.data.writeUInt8(length, this.writerIndex++);
    }
    writeLength16LE(length) {
        this.ensureLength(2);
        this.data.writeUInt16LE(length, this.writerIndex);
        this.writerIndex += 2;
    }
    writeLength32LE(length) {
        this.ensureLength(4);
        this.data.writeUInt32LE(length, this.writerIndex);
        this.writerIndex += 4;
    }
    writeLength64LE(length) {
        this.ensureLength(8);
        hapCrypto.writeUInt64LE(length, this.data, this.writerIndex);
        this.writerIndex += 8;
    }
    writeUTF8(utf8) {
        if (utf8.length === 0) {
            // a one-byte value, which is never tracked for back-references (see DataStreamReader.trackData)
            this.writeTag(DataFormatTags.UTF8_LENGTH_START);
            return;
        }
        if (this.compressDataIfPossible(utf8)) {
            return;
        }
        const length = Buffer.byteLength(utf8);
        if (length <= 32) {
            this.ensureLength(1 + length);
            this.writeTag(DataFormatTags.UTF8_LENGTH_START + length);
            this._writeUTF8(utf8);
        }
        else if (length <= 255) {
            this.writeUTF8_Length8(utf8);
        }
        else if (length <= 65535) {
            this.writeUTF8_Length16LE(utf8);
        }
        else if (length <= 4294967295) {
            this.writeUTF8_Length32LE(utf8);
        }
        else { // a string can never be longer than a number can count
            this.writeUTF8_Length64LE(utf8);
        }
    }
    _writeUTF8(utf8) {
        const byteLength = Buffer.byteLength(utf8);
        this.ensureLength(byteLength);
        this.data.write(utf8, this.writerIndex, byteLength, 'utf8');
        this.writerIndex += byteLength;
    }
    writeUTF8_Length8(utf8) {
        const length = Buffer.byteLength(utf8);
        this.ensureLength(2 + length);
        this.writeTag(DataFormatTags.UTF8_LENGTH8);
        this.writeLength8(length);
        this._writeUTF8(utf8);
    }
    writeUTF8_Length16LE(utf8) {
        const length = Buffer.byteLength(utf8);
        this.ensureLength(3 + length);
        this.writeTag(DataFormatTags.UTF8_LENGTH16LE);
        this.writeLength16LE(length);
        this._writeUTF8(utf8);
    }
    writeUTF8_Length32LE(utf8) {
        const length = Buffer.byteLength(utf8);
        this.ensureLength(5 + length);
        this.writeTag(DataFormatTags.UTF8_LENGTH32LE);
        this.writeLength32LE(length);
        this._writeUTF8(utf8);
    }
    writeUTF8_Length64LE(utf8) {
        const length = Buffer.byteLength(utf8);
        this.ensureLength(9 + length);
        this.writeTag(DataFormatTags.UTF8_LENGTH64LE);
        this.writeLength64LE(length);
        this._writeUTF8(utf8);
    }
    writeData(data) {
        if (data.length === 0) {
            // a one-byte value, which is never tracked for back-references (see DataStreamReader.trackData)
            this.writeTag(DataFormatTags.DATA_LENGTH_START);
            return;
        }
        if (this.compressDataIfPossible(data)) {
            return;
        }
        if (data.length <= 32) {
            this.writeTag(DataFormatTags.DATA_LENGTH_START + data.length);
            this._writeData(data);
        }
        else if (data.length <= 255) {
            this.writeData_Length8(data);
        }
        else if (data.length <= 65535) {
            this.writeData_Length16LE(data);
        }
        else if (data.length <= 4294967295) {
            this.writeData_Length32LE(data);
        }
        else { // a buffer can never be longer than a number can count
            this.writeData_Length64LE(data);
        }
    }
    _writeData(data) {
        this.ensureLength(data.length);
        for (let i = 0; i < data.length; i++) {
            this.data[this.writerIndex++] = data[i];
        }
    }
    writeData_Length8(data) {
        this.ensureLength(2 + data.length);
        this.writeTag(DataFormatTags.DATA_LENGTH8);
        this.writeLength8(data.length);
        this._writeData(data);
    }
    writeData_Length16LE(data) {
        this.ensureLength(3 + data.length);
        this.writeTag(DataFormatTags.DATA_LENGTH16LE);
        this.writeLength16LE(data.length);
        this._writeData(data);
    }
    writeData_Length32LE(data) {
        this.ensureLength(5 + data.length);
        this.writeTag(DataFormatTags.DATA_LENGTH32LE);
        this.writeLength32LE(data.length);
        this._writeData(data);
    }
    writeData_Length64LE(data) {
        this.ensureLength(9 + data.length);
        this.writeTag(DataFormatTags.DATA_LENGTH64LE);
        this.writeLength64LE(data.length);
        this._writeData(data);
    }
    writeSecondsSince2001_01_01(seconds) {
        if (this.compressDataIfPossible(seconds)) {
            return;
        }
        this.ensureLength(9);
        this.writeTag(DataFormatTags.DATE);
        this.data.writeDoubleLE(seconds.value, this.writerIndex);
        this.writerIndex += 8;
    }
    writeUUID(uuid_string) {
        assert(uuid.isValid(uuid_string), 'supplied uuid is invalid');
        if (this.compressDataIfPossible(new UUID(uuid_string))) {
            return;
        }
        this.ensureLength(17);
        this.writeTag(DataFormatTags.UUID);
        uuid.write(uuid_string, this.data, this.writerIndex);
        this.writerIndex += 16;
    }
}
//# sourceMappingURL=DataStreamParser.js.map