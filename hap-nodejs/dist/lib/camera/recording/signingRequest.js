import { createPublicKey, generateKeyPair, sign } from 'node:crypto';
import { promisify } from 'node:util';
import * as der from '../../util/der.js';
/**
 * The length of the nonce a hub writes to Camera Client CSR, in bytes.
 */
export const NONCE_LENGTH = 32;
// The common name attribute of a subject, and ECDSA with SHA-256 with its parameters absent, RFC 5758 section 3.2.
const COMMON_NAME = '2.5.4.3';
const ECDSA_WITH_SHA256 = '1.2.840.10045.4.3.2';
const generateKeyPairAsync = promisify(generateKeyPair);
/**
 * Builds the RFC 2986 certificate signing request a hub certifies, in the shape the hubs accept: version 0, a subject of one common name, the key's
 * SubjectPublicKeyInfo, an empty attribute set, and the request signed with ECDSA and SHA-256 in the DER form X.509 carries. Each call makes a fresh P-256
 * key: the key signs exactly its own request and the one nonce of the call that made it, and never anything a caller chooses later.
 * @param nonce - The nonce the hub wrote, which must be {@link NONCE_LENGTH} bytes long.
 * @param subject - The common name of the request's subject.
 * @returns The request, the nonce's signature and the private key.
 */
export async function createSigningRequest(nonce, subject) {
    if (nonce.length !== NONCE_LENGTH) {
        throw new RangeError(`A signing request's nonce must be ${NONCE_LENGTH} bytes long, got ${nonce.length}.`);
    }
    if (subject === '') {
        throw new RangeError('A signing request needs a subject, got an empty string.');
    }
    const { privateKey } = await generateKeyPairAsync('ec', { namedCurve: 'P-256' });
    const info = der.sequence(der.integer(0n), der.sequence(der.set(der.sequence(der.objectIdentifier(COMMON_NAME), der.utf8String(subject)))), createPublicKey(privateKey).export({ format: 'der', type: 'spki' }), der.context(0));
    const csr = der.sequence(info, der.sequence(der.objectIdentifier(ECDSA_WITH_SHA256)), der.bitString(sign('sha256', info, { dsaEncoding: 'der', key: privateKey })));
    // The hubs verify the nonce's signature in the fixed-width r and s form of IEEE P1363 and refuse the DER form.
    const nonceSignature = sign('sha256', nonce, { dsaEncoding: 'ieee-p1363', key: privateKey });
    return { csr, nonceSignature, privateKey };
}
//# sourceMappingURL=signingRequest.js.map