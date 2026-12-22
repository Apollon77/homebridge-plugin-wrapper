import { Buffer } from 'node:buffer';
import { encode } from '../../util/tlv.js';
import { decodeBase64Fields, decodeFields, optionalField, readEnum, readString, readUInt16, readUInt32, readUUID, requiredField, writeString, writeUInt8, writeUInt16, writeUInt32, writeUUID, } from './tlvFields.js';
/* The Setup Endpoints codec, one for every stream management service that carries the characteristic, because the hubs write the same R15 bytes to the
 * legacy and the multi-tier service alike. The tag enums carry the names the stream management spec's comments use for R15's tables. A key and a salt are
 * carried as their raw bytes with no length rule, and the Disabled suite reads an absent key or salt as zero-length, the form R15 requires that suite to
 * send.
 */
var SetupEndpointsTypes;
(function (SetupEndpointsTypes) {
    SetupEndpointsTypes[SetupEndpointsTypes["SESSION_ID"] = 1] = "SESSION_ID";
    SetupEndpointsTypes[SetupEndpointsTypes["CONTROLLER_ADDRESS"] = 3] = "CONTROLLER_ADDRESS";
    SetupEndpointsTypes[SetupEndpointsTypes["VIDEO_SRTP_PARAMETERS"] = 4] = "VIDEO_SRTP_PARAMETERS";
    SetupEndpointsTypes[SetupEndpointsTypes["AUDIO_SRTP_PARAMETERS"] = 5] = "AUDIO_SRTP_PARAMETERS";
})(SetupEndpointsTypes || (SetupEndpointsTypes = {}));
var AddressTypes;
(function (AddressTypes) {
    AddressTypes[AddressTypes["ADDRESS_VERSION"] = 1] = "ADDRESS_VERSION";
    AddressTypes[AddressTypes["ADDRESS"] = 2] = "ADDRESS";
    AddressTypes[AddressTypes["VIDEO_RTP_PORT"] = 3] = "VIDEO_RTP_PORT";
    AddressTypes[AddressTypes["AUDIO_RTP_PORT"] = 4] = "AUDIO_RTP_PORT";
})(AddressTypes || (AddressTypes = {}));
var IPAddressVersion;
(function (IPAddressVersion) {
    IPAddressVersion[IPAddressVersion["IPV4"] = 0] = "IPV4";
    IPAddressVersion[IPAddressVersion["IPV6"] = 1] = "IPV6";
})(IPAddressVersion || (IPAddressVersion = {}));
const IP_ADDRESS_VERSION_VALUES = new Set([
    IPAddressVersion.IPV4,
    IPAddressVersion.IPV6,
]);
var SRTPParametersTypes;
(function (SRTPParametersTypes) {
    SRTPParametersTypes[SRTPParametersTypes["SRTP_CRYPTO_SUITE"] = 1] = "SRTP_CRYPTO_SUITE";
    SRTPParametersTypes[SRTPParametersTypes["MASTER_KEY"] = 2] = "MASTER_KEY";
    SRTPParametersTypes[SRTPParametersTypes["MASTER_SALT"] = 3] = "MASTER_SALT";
})(SRTPParametersTypes || (SRTPParametersTypes = {}));
var SetupEndpointsResponseTypes;
(function (SetupEndpointsResponseTypes) {
    SetupEndpointsResponseTypes[SetupEndpointsResponseTypes["SESSION_ID"] = 1] = "SESSION_ID";
    SetupEndpointsResponseTypes[SetupEndpointsResponseTypes["STATUS"] = 2] = "STATUS";
    SetupEndpointsResponseTypes[SetupEndpointsResponseTypes["ACCESSORY_ADDRESS"] = 3] = "ACCESSORY_ADDRESS";
    SetupEndpointsResponseTypes[SetupEndpointsResponseTypes["VIDEO_SRTP_PARAMETERS"] = 4] = "VIDEO_SRTP_PARAMETERS";
    SetupEndpointsResponseTypes[SetupEndpointsResponseTypes["AUDIO_SRTP_PARAMETERS"] = 5] = "AUDIO_SRTP_PARAMETERS";
    SetupEndpointsResponseTypes[SetupEndpointsResponseTypes["VIDEO_SSRC"] = 6] = "VIDEO_SSRC";
    SetupEndpointsResponseTypes[SetupEndpointsResponseTypes["AUDIO_SSRC"] = 7] = "AUDIO_SSRC";
})(SetupEndpointsResponseTypes || (SetupEndpointsResponseTypes = {}));
/**
 * @group Camera
 */
export var SRTPCryptoSuites;
(function (SRTPCryptoSuites) {
    SRTPCryptoSuites[SRTPCryptoSuites["AES_CM_128_HMAC_SHA1_80"] = 0] = "AES_CM_128_HMAC_SHA1_80";
    SRTPCryptoSuites[SRTPCryptoSuites["AES_CM_256_HMAC_SHA1_80"] = 1] = "AES_CM_256_HMAC_SHA1_80";
    SRTPCryptoSuites[SRTPCryptoSuites["NONE"] = 2] = "NONE";
})(SRTPCryptoSuites || (SRTPCryptoSuites = {}));
// The SRTP Crypto Suite values R15 defines, which every codec that reads the field decodes against.
export const SRTP_CRYPTO_SUITES_VALUES = new Set([
    SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80,
    SRTPCryptoSuites.AES_CM_256_HMAC_SHA1_80,
    SRTPCryptoSuites.NONE,
]);
/**
 * The status a Setup Endpoints answer carries.
 */
export var SetupEndpointsStatus;
(function (SetupEndpointsStatus) {
    SetupEndpointsStatus[SetupEndpointsStatus["SUCCESS"] = 0] = "SUCCESS";
    /**
     * Every stream the service offers is in use.
     */
    SetupEndpointsStatus[SetupEndpointsStatus["BUSY"] = 1] = "BUSY";
    SetupEndpointsStatus[SetupEndpointsStatus["ERROR"] = 2] = "ERROR";
})(SetupEndpointsStatus || (SetupEndpointsStatus = {}));
const SETUP_ENDPOINTS_STATUS_VALUES = new Set([
    SetupEndpointsStatus.SUCCESS,
    SetupEndpointsStatus.BUSY,
    SetupEndpointsStatus.ERROR,
]);
function encodeAddress(address) {
    return encode(AddressTypes.ADDRESS_VERSION, writeUInt8(address.addressVersion === 'ipv6'
        ? IPAddressVersion.IPV6
        : IPAddressVersion.IPV4), AddressTypes.ADDRESS, writeString(address.address), AddressTypes.VIDEO_RTP_PORT, writeUInt16(address.videoRTPPort), AddressTypes.AUDIO_RTP_PORT, writeUInt16(address.audioRTPPort));
}
function decodeAddress(buffer) {
    const fields = decodeFields(buffer);
    const version = readEnum(requiredField(fields, AddressTypes.ADDRESS_VERSION, 'IP address version'), IP_ADDRESS_VERSION_VALUES);
    return {
        addressVersion: version === IPAddressVersion.IPV6
            ? 'ipv6'
            : 'ipv4',
        address: readString(requiredField(fields, AddressTypes.ADDRESS, 'IP Address')),
        videoRTPPort: readUInt16(requiredField(fields, AddressTypes.VIDEO_RTP_PORT, 'Video RTP port')),
        audioRTPPort: readUInt16(requiredField(fields, AddressTypes.AUDIO_RTP_PORT, 'Audio RTP port')),
    };
}
function encodeSRTPParameters(parameters) {
    return encode(SRTPParametersTypes.SRTP_CRYPTO_SUITE, writeUInt8(parameters.cryptoSuite), SRTPParametersTypes.MASTER_KEY, parameters.masterKey, SRTPParametersTypes.MASTER_SALT, parameters.masterSalt);
}
function decodeSRTPParameters(buffer) {
    const fields = decodeFields(buffer);
    const cryptoSuite = readEnum(requiredField(fields, SRTPParametersTypes.SRTP_CRYPTO_SUITE, 'SRTP Crypto Suite'), SRTP_CRYPTO_SUITES_VALUES);
    // The Disabled suite sends a zero-length key and salt: an absent one reads the same, while every other suite needs the key and the salt.
    const keyField = (tag, name) => cryptoSuite === SRTPCryptoSuites.NONE
        ? optionalField(fields, tag, name)?.value ?? Buffer.alloc(0)
        : requiredField(fields, tag, name).value;
    return {
        cryptoSuite,
        masterKey: keyField(SRTPParametersTypes.MASTER_KEY, 'SRTP Master Key'),
        masterSalt: keyField(SRTPParametersTypes.MASTER_SALT, 'SRTP Master Salt'),
    };
}
/**
 * Decodes a Setup Endpoints write, checking every field before the caller changes any state.
 * @param value - The base64 characteristic value.
 * @returns The write's model.
 */
export function decodeSetupEndpointsRequest(value) {
    const fields = decodeBase64Fields(value);
    return {
        sessionIdentifier: readUUID(requiredField(fields, SetupEndpointsTypes.SESSION_ID, 'Session ID')),
        controllerAddress: decodeAddress(requiredField(fields, SetupEndpointsTypes.CONTROLLER_ADDRESS, 'Controller Address').value),
        videoSRTPParameters: decodeSRTPParameters(requiredField(fields, SetupEndpointsTypes.VIDEO_SRTP_PARAMETERS, 'SRTP Parameters for Video').value),
        audioSRTPParameters: decodeSRTPParameters(requiredField(fields, SetupEndpointsTypes.AUDIO_SRTP_PARAMETERS, 'SRTP Parameters for Audio').value),
    };
}
/**
 * Encodes a Setup Endpoints answer.
 * @param response - The answer's model.
 * @returns The base64 characteristic value.
 */
export function encodeSetupEndpointsResponse(response) {
    const session = response.sessionIdentifier === undefined
        ? Buffer.alloc(0)
        : encode(SetupEndpointsResponseTypes.SESSION_ID, writeUUID(response.sessionIdentifier, 'Session Identifier'));
    const status = encode(SetupEndpointsResponseTypes.STATUS, writeUInt8(response.status));
    if (response.status !== SetupEndpointsStatus.SUCCESS) {
        return Buffer.concat([session, status]).toString('base64');
    }
    return Buffer.concat([
        session,
        status,
        encode(SetupEndpointsResponseTypes.ACCESSORY_ADDRESS, encodeAddress(response.accessoryAddress), SetupEndpointsResponseTypes.VIDEO_SRTP_PARAMETERS, encodeSRTPParameters(response.videoSRTPParameters), SetupEndpointsResponseTypes.AUDIO_SRTP_PARAMETERS, encodeSRTPParameters(response.audioSRTPParameters), SetupEndpointsResponseTypes.VIDEO_SSRC, writeUInt32(response.videoSSRC), SetupEndpointsResponseTypes.AUDIO_SSRC, writeUInt32(response.audioSSRC)),
    ]).toString('base64');
}
// The answer to a read from a connection that holds no answer of its own, before any write, after a refused one, without a connection or while
// streaming is disabled: Error, naming no session, as R15 requires of a read before any write.
export const SETUP_ENDPOINTS_ERROR = encodeSetupEndpointsResponse({ status: SetupEndpointsStatus.ERROR });
/**
 * Encodes a Setup Endpoints write, as a controller sends it.
 * @param request - The write's model.
 * @returns The base64 characteristic value.
 */
export function encodeSetupEndpointsRequest(request) {
    return encode(SetupEndpointsTypes.SESSION_ID, writeUUID(request.sessionIdentifier, 'Session ID'), SetupEndpointsTypes.CONTROLLER_ADDRESS, encodeAddress(request.controllerAddress), SetupEndpointsTypes.VIDEO_SRTP_PARAMETERS, encodeSRTPParameters(request.videoSRTPParameters), SetupEndpointsTypes.AUDIO_SRTP_PARAMETERS, encodeSRTPParameters(request.audioSRTPParameters)).toString('base64');
}
/**
 * Decodes a Setup Endpoints answer, as a controller reads it.
 * @param value - The base64 characteristic value.
 * @returns The answer's model.
 */
export function decodeSetupEndpointsResponse(value) {
    const fields = decodeBase64Fields(value);
    const status = readEnum(requiredField(fields, SetupEndpointsResponseTypes.STATUS, 'Status'), SETUP_ENDPOINTS_STATUS_VALUES);
    if (status !== SetupEndpointsStatus.SUCCESS) {
        const session = optionalField(fields, SetupEndpointsResponseTypes.SESSION_ID, 'Session Identifier');
        return session === undefined
            ? { status }
            : {
                status,
                sessionIdentifier: readUUID(session),
            };
    }
    return {
        status,
        sessionIdentifier: readUUID(requiredField(fields, SetupEndpointsResponseTypes.SESSION_ID, 'Session Identifier')),
        accessoryAddress: decodeAddress(requiredField(fields, SetupEndpointsResponseTypes.ACCESSORY_ADDRESS, 'Accessory Address').value),
        videoSRTPParameters: decodeSRTPParameters(requiredField(fields, SetupEndpointsResponseTypes.VIDEO_SRTP_PARAMETERS, 'SRTP Parameters for Video').value),
        audioSRTPParameters: decodeSRTPParameters(requiredField(fields, SetupEndpointsResponseTypes.AUDIO_SRTP_PARAMETERS, 'SRTP Parameters for Audio').value),
        videoSSRC: readUInt32(requiredField(fields, SetupEndpointsResponseTypes.VIDEO_SSRC, 'SynchronizationSource for Video')),
        audioSSRC: readUInt32(requiredField(fields, SetupEndpointsResponseTypes.AUDIO_SSRC, 'SynchronizationSource for Audio')),
    };
}
//# sourceMappingURL=setupEndpoints.js.map