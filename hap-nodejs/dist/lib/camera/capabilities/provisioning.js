import { encode } from '../../util/tlv.js';
import { decodeBase64Fields, readBoolean, readUInt64, requiredField, writeBoolean, writeUInt64 } from './tlvFields.js';
const CameraKeyTypes = {
    KEY: 0x01,
    KEY_NUMBER: 0x02,
};
const CameraKeyIDTypes = {
    KEY_ID: 0x01,
};
const CameraClientCSRRequestTypes = {
    NONCE: 0x01,
};
const CameraClientCSRResponseTypes = {
    CSR: 0x01,
    NONCE_SIGNATURE: 0x02,
};
const CameraClientCertificateRequestTypes = {
    CLIENT_CERTIFICATE: 0x01,
    CA: 0x02,
};
const CameraClientCertificateStatusTypes = {
    NEEDS_UPDATE: 0x01,
};
/**
 * Encodes a Camera Key value.
 * @param payload - The value's model.
 * @returns The base64 characteristic value.
 */
export function encodeCameraKey(payload) {
    return encode(CameraKeyTypes.KEY, payload.key, CameraKeyTypes.KEY_NUMBER, writeUInt64(payload.keyNumber)).toString('base64');
}
/**
 * Decodes a Camera Key value.
 * @param value - The base64 characteristic value.
 * @returns The value's model.
 */
export function decodeCameraKey(value) {
    const fields = decodeBase64Fields(value);
    return {
        key: requiredField(fields, CameraKeyTypes.KEY, 'Key').value,
        keyNumber: readUInt64(requiredField(fields, CameraKeyTypes.KEY_NUMBER, 'Key Number')),
    };
}
/**
 * Encodes a Camera Key ID value.
 * @param payload - The value's model.
 * @returns The base64 characteristic value.
 */
export function encodeCameraKeyID(payload) {
    return encode(CameraKeyIDTypes.KEY_ID, writeUInt64(payload.keyID)).toString('base64');
}
/**
 * Decodes a Camera Key ID value.
 * @param value - The base64 characteristic value.
 * @returns The value's model.
 */
export function decodeCameraKeyID(value) {
    return {
        keyID: readUInt64(requiredField(decodeBase64Fields(value), CameraKeyIDTypes.KEY_ID, 'Key ID')),
    };
}
/**
 * Encodes a Camera Client CSR write.
 * @param request - The write's model.
 * @returns The base64 characteristic value.
 */
export function encodeCameraClientCSRRequest(request) {
    return encode(CameraClientCSRRequestTypes.NONCE, request.nonce).toString('base64');
}
/**
 * Decodes a Camera Client CSR write.
 * @param value - The base64 characteristic value.
 * @returns The write's model.
 */
export function decodeCameraClientCSRRequest(value) {
    return {
        nonce: requiredField(decodeBase64Fields(value), CameraClientCSRRequestTypes.NONCE, 'Nonce').value,
    };
}
/**
 * Encodes the write response of Camera Client CSR.
 * @param response - The response's model.
 * @returns The base64 characteristic value.
 */
export function encodeCameraClientCSRResponse(response) {
    return encode(CameraClientCSRResponseTypes.CSR, response.csr, CameraClientCSRResponseTypes.NONCE_SIGNATURE, response.nonceSignature).toString('base64');
}
/**
 * Decodes the write response of Camera Client CSR.
 * @param value - The base64 characteristic value.
 * @returns The response's model.
 */
export function decodeCameraClientCSRResponse(value) {
    const fields = decodeBase64Fields(value);
    return {
        csr: requiredField(fields, CameraClientCSRResponseTypes.CSR, 'CSR').value,
        nonceSignature: requiredField(fields, CameraClientCSRResponseTypes.NONCE_SIGNATURE, 'Nonce Signature').value,
    };
}
/**
 * Encodes a Camera Client Certificate write.
 * @param request - The write's model.
 * @returns The base64 characteristic value.
 */
export function encodeCameraClientCertificateRequest(request) {
    return encode(CameraClientCertificateRequestTypes.CLIENT_CERTIFICATE, request.clientCertificate, CameraClientCertificateRequestTypes.CA, request.ca).toString('base64');
}
/**
 * Decodes a Camera Client Certificate write.
 * @param value - The base64 characteristic value.
 * @returns The write's model.
 */
export function decodeCameraClientCertificateRequest(value) {
    const fields = decodeBase64Fields(value);
    return {
        clientCertificate: requiredField(fields, CameraClientCertificateRequestTypes.CLIENT_CERTIFICATE, 'Client Certificate').value,
        ca: requiredField(fields, CameraClientCertificateRequestTypes.CA, 'CA').value,
    };
}
/**
 * Encodes a Camera Client Certificate Status value.
 * @param payload - The value's model.
 * @returns The base64 characteristic value.
 */
export function encodeCameraClientCertificateStatus(payload) {
    return encode(CameraClientCertificateStatusTypes.NEEDS_UPDATE, writeBoolean(payload.needsUpdate)).toString('base64');
}
/**
 * Decodes a Camera Client Certificate Status value.
 * @param value - The base64 characteristic value.
 * @returns The value's model.
 */
export function decodeCameraClientCertificateStatus(value) {
    return {
        needsUpdate: readBoolean(requiredField(decodeBase64Fields(value), CameraClientCertificateStatusTypes.NEEDS_UPDATE, 'Needs Update')),
    };
}
//# sourceMappingURL=provisioning.js.map