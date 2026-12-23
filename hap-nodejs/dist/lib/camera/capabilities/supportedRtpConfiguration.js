import { encode } from '../../util/tlv.js';
import { SRTP_CRYPTO_SUITES_VALUES } from './setupEndpoints.js';
import { decodeBase64Fields, listField, readEnum, writeUInt8 } from './tlvFields.js';
/* The Supported RTP Configuration codec, R15 9.74's table: one SRTP Crypto Suite item per suite the camera supports, each one octet under its own tag and
 * delimited from the next. The legacy and the multi-tier stream management services both advertise through it. The bytes a hub reads are written once.
 */
var SupportedRTPConfigurationTypes;
(function (SupportedRTPConfigurationTypes) {
    SupportedRTPConfigurationTypes[SupportedRTPConfigurationTypes["SRTP_CRYPTO_SUITE"] = 2] = "SRTP_CRYPTO_SUITE";
})(SupportedRTPConfigurationTypes || (SupportedRTPConfigurationTypes = {}));
/**
 * Encodes the Supported RTP Configuration value for the suites a camera supports, in their order.
 * @param cryptoSuites - The supported SRTP crypto suites, at least one.
 * @returns The base64 TLV8 value.
 */
export function encodeSupportedRTPConfiguration(cryptoSuites) {
    if (cryptoSuites.length === 0) {
        throw new RangeError('The Supported RTP Configuration needs at least one SRTP Crypto Suite.');
    }
    return encode(SupportedRTPConfigurationTypes.SRTP_CRYPTO_SUITE, cryptoSuites.map(writeUInt8)).toString('base64');
}
/**
 * Decodes a Supported RTP Configuration value into the suites it lists, in their order.
 * @param value - The base64 TLV8 value.
 * @returns The SRTP crypto suites.
 */
export function decodeSupportedRTPConfiguration(value) {
    const suites = listField(decodeBase64Fields(value), SupportedRTPConfigurationTypes.SRTP_CRYPTO_SUITE);
    if (suites.length === 0) {
        throw new RangeError('The SRTP Crypto Suite field is missing.');
    }
    return suites.map(suite => readEnum({ name: 'SRTP Crypto Suite', value: suite }, SRTP_CRYPTO_SUITES_VALUES));
}
//# sourceMappingURL=supportedRtpConfiguration.js.map