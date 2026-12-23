import { Buffer } from 'node:buffer';
import { encode } from '../../util/tlv.js';
import { decodeBase64Fields, readEnum, readUInt32, readUUID, requiredField, writeUInt8, writeUInt32, writeUUID } from './tlvFields.js';
const RTPStreamingControlTypes = {
    SESSION_IDENTIFIER: 0x01,
    COMMAND: 0x02,
    VIDEO_TIER: 0x03,
    VIDEO_SSRC: 0x04,
    AUDIO_TIER: 0x05,
    AUDIO_SSRC: 0x06,
};
const RTPStreamingStatusTypes = {
    SESSION_IDENTIFIER: 0x01,
    STATUS: 0x02,
};
/**
 * The command an RTP Streaming Control write carries.
 */
export const RTPStreamingCommand = {
    END: 1,
    START: 2,
};
const RTP_STREAMING_COMMAND_VALUES = new Set(Object.values(RTPStreamingCommand));
/**
 * The status of an RTP Streaming Control command.
 */
export const RTPStreamingStatus = {
    SUCCESS: 0,
    UNKNOWN_SESSION_IDENTIFIER: 1,
    /**
     * An end for a stream that is not started.
     */
    NO_SUCH_STREAM: 2,
    BUSY: 3,
    ERROR: 4,
};
const RTP_STREAMING_STATUS_VALUES = new Set(Object.values(RTPStreamingStatus));
/**
 * Encodes an RTP Streaming Control write.
 * @param request - The write's model.
 * @returns The base64 characteristic value.
 */
export function encodeRTPStreamingControlRequest(request) {
    const commandFields = encode(RTPStreamingControlTypes.SESSION_IDENTIFIER, writeUUID(request.sessionIdentifier, 'Session Identifier'), RTPStreamingControlTypes.COMMAND, writeUInt8(request.command));
    if (request.command === RTPStreamingCommand.END) {
        return commandFields.toString('base64');
    }
    return Buffer.concat([
        commandFields,
        encode(RTPStreamingControlTypes.VIDEO_TIER, writeUInt32(request.videoTier), RTPStreamingControlTypes.VIDEO_SSRC, writeUInt32(request.videoSSRC), RTPStreamingControlTypes.AUDIO_TIER, writeUInt32(request.audioTier), RTPStreamingControlTypes.AUDIO_SSRC, writeUInt32(request.audioSSRC)),
    ]).toString('base64');
}
/**
 * Decodes an RTP Streaming Control write. An end ignores any tier or SSRC field it carries.
 * @param value - The base64 characteristic value.
 * @returns The write's model.
 */
export function decodeRTPStreamingControlRequest(value) {
    const fields = decodeBase64Fields(value);
    const sessionIdentifier = readUUID(requiredField(fields, RTPStreamingControlTypes.SESSION_IDENTIFIER, 'Session Identifier'));
    const command = readEnum(requiredField(fields, RTPStreamingControlTypes.COMMAND, 'Command'), RTP_STREAMING_COMMAND_VALUES);
    if (command === RTPStreamingCommand.END) {
        return { sessionIdentifier, command };
    }
    return {
        sessionIdentifier,
        command,
        videoTier: readUInt32(requiredField(fields, RTPStreamingControlTypes.VIDEO_TIER, 'Video Tier')),
        videoSSRC: readUInt32(requiredField(fields, RTPStreamingControlTypes.VIDEO_SSRC, 'Video SSRC')),
        audioTier: readUInt32(requiredField(fields, RTPStreamingControlTypes.AUDIO_TIER, 'Audio Tier')),
        audioSSRC: readUInt32(requiredField(fields, RTPStreamingControlTypes.AUDIO_SSRC, 'Audio SSRC')),
    };
}
/**
 * Encodes the status of an RTP Streaming Control command.
 * @param response - The status's model.
 * @returns The base64 characteristic value.
 */
export function encodeRTPStreamingControlResponse(response) {
    return encode(RTPStreamingStatusTypes.SESSION_IDENTIFIER, writeUUID(response.sessionIdentifier, 'Session Identifier'), RTPStreamingStatusTypes.STATUS, writeUInt8(response.status)).toString('base64');
}
/**
 * Decodes the status of an RTP Streaming Control command.
 * @param value - The base64 characteristic value.
 * @returns The status's model.
 */
export function decodeRTPStreamingControlResponse(value) {
    const fields = decodeBase64Fields(value);
    return {
        sessionIdentifier: readUUID(requiredField(fields, RTPStreamingStatusTypes.SESSION_IDENTIFIER, 'Session Identifier')),
        status: readEnum(requiredField(fields, RTPStreamingStatusTypes.STATUS, 'Status'), RTP_STREAMING_STATUS_VALUES),
    };
}
//# sourceMappingURL=rtpStreaming.js.map