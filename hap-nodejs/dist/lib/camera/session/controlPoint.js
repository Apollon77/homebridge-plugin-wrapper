import { HAPStatus } from '../../HAPServer.js';
import { errorMessage } from '../../util/errors.js';
import { HapStatusError } from '../../util/hapStatusError.js';
import { UnreadableWriteError } from '../../util/unreadableWriteError.js';
/**
 * Wires a control point's writes. A write without a connection, which only a plugin makes, and a write the decoder refuses are refused with
 * {@link HAPStatus.INVALID_VALUE_IN_REQUEST}; every other write runs its handler and encodes the response inside one command of the service's queue, which
 * makes each command atomic across its awaits, and answers with the encoded response. A response the encoder refuses goes to the refusal, inside the same
 * command, and the refusal's own response is encoded and answers the write; without a refusal, the encoder's throw rejects the write. The control point is
 * transient by its definition. The Characteristic holds that answer for its writer, and it reaches the writer in the write response and on the writer's
 * plain reads alone. A control point with no write response encodes no answer: its writer holds none and its plain reads reach its read handler.
 * @param characteristic - The control point.
 * @param queue - The service's command queue.
 * @param debug - The owner's debug writer. Each write's debug events go on the owner's debug name's channel.
 * @param decode - Decodes a written value, and throws on one it refuses.
 * @param handle - Answers a decoded request for the connection that wrote it.
 * @param encode - Encodes a response, and throws on one its codec cannot carry; it answers nothing for a control point with no write response.
 * @param refuse - Answers a response the encoder refuses, given that response and the encoder's error.
 */
export function wireControlPoint(characteristic, queue, debug, decode, handle, encode, refuse) {
    characteristic.onSet(async (value, _context, connection) => {
        if (!connection) {
            debug('write-refused-no-connection', () => ({
                characteristic: characteristic.displayName,
                sentence: `${characteristic.displayName} refuses a write without a connection.`,
            }));
            throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST);
        }
        let request;
        try {
            request = decode(value);
        }
        catch (error) {
            debug('write-refused-undecodable', () => ({
                characteristic: characteristic.displayName,
                message: errorMessage(error),
                sentence: `${characteristic.displayName} refuses a write it cannot decode: ${errorMessage(error)}`,
            }));
            throw new UnreadableWriteError();
        }
        // The response is encoded inside its command, and a refusal answers from the state the command left, before any later write runs.
        return await queue.run(async () => {
            let response = await handle(request, connection);
            let encoded;
            try {
                encoded = encode(response);
            }
            catch (error) {
                if (!refuse) {
                    throw error;
                }
                response = await refuse(response, error);
                encoded = encode(response);
            }
            if ('status' in response && typeof response.status === 'number') {
                const status = response.status;
                debug('write-answered', () => ({
                    characteristic: characteristic.displayName,
                    sentence: `${characteristic.displayName} answers with status ${status}.`,
                    status,
                }));
            }
            else {
                debug('write-answered', () => ({
                    characteristic: characteristic.displayName,
                    sentence: `${characteristic.displayName} answers.`,
                }));
            }
            return encoded;
        });
    });
}
/**
 * Releases the answers a connection holds on every control point of a service, or every connection's. The control points are the service's transient
 * characteristics, and the definitions' flag names each one this releases.
 * @param service - The service whose control points hold the answers.
 * @param connection - The connection whose answers are released, or none to release every connection's.
 */
export function releaseControlPointAnswers(service, connection) {
    for (const characteristic of service.characteristics) {
        if (characteristic.props.transient) {
            characteristic.releaseTransientAnswers(connection);
        }
    }
}
//# sourceMappingURL=controlPoint.js.map