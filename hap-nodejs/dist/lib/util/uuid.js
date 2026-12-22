/* global NodeJS */
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
export const BASE_UUID = '-0000-1000-8000-0026BB765291';
// http://stackoverflow.com/a/25951500/66673
export function generate(data) {
    const sha1sum = crypto.createHash('sha1');
    sha1sum.update(data);
    const s = sha1sum.digest('hex');
    let i = -1;
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        i += 1;
        switch (c) {
            case 'y':
                return ((Number.parseInt(`0x${s[i]}`, 16) & 0x3) | 0x8).toString(16);
            case 'x':
            default:
                return s[i];
        }
    });
}
const VALID_UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isValid(UUID) {
    return VALID_UUID_REGEX.test(UUID);
}
export function unparse(buf, offset = 0) {
    if (!Buffer.isBuffer(buf)) {
        throw new TypeError('A UUID can only be read from a Buffer');
    }
    if (buf.length < offset + 16) {
        throw new RangeError(`A UUID takes 16 bytes, but the buffer of ${buf.length} bytes has only ${Math.max(buf.length - offset, 0)} from offset ${offset} on`);
    }
    let i = offset;
    return `${buf.toString('hex', i, (i += 4))}-${buf.toString('hex', i, (i += 2))}-${buf.toString('hex', i, (i += 2))}-${buf.toString('hex', i, (i += 2))}-${buf.toString('hex', i, i + 6)}`;
}
export function write(uuid, buf, offset = 0) {
    const buffer = Buffer.from(uuid.replace(/-/g, ''), 'hex');
    if (buf) {
        buffer.copy(buf, offset);
        return buf;
    }
    else {
        return buffer;
    }
}
const SHORT_FORM_REGEX = /^0*([0-9a-f]{1,8})-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
export function toShortForm(uuid, base = BASE_UUID) {
    if (!isValid(uuid)) {
        throw new TypeError('uuid was not a valid UUID or short form UUID');
    }
    if (base && !isValid(`00000000${base}`)) {
        throw new TypeError('base was not a valid base UUID');
    }
    // Hexadecimal digits mean the same whatever their case, and the UUID and the base are each read in uppercase before the one is matched against the other.
    if (base && !uuid.toUpperCase().endsWith(base.toUpperCase())) {
        return uuid.toUpperCase();
    }
    return uuid.replace(SHORT_FORM_REGEX, '$1').toUpperCase();
}
const VALID_SHORT_REGEX = /^[0-9a-f]{1,8}$/i;
export function toLongForm(uuid, base = BASE_UUID) {
    if (isValid(uuid)) {
        return uuid.toUpperCase();
    }
    if (!VALID_SHORT_REGEX.test(uuid)) {
        throw new TypeError('uuid was not a valid UUID or short form UUID');
    }
    if (!isValid(`00000000${base}`)) {
        throw new TypeError('base was not a valid base UUID');
    }
    return ((`00000000${uuid}`).substr(-8) + base).toUpperCase();
}
//# sourceMappingURL=uuid.js.map