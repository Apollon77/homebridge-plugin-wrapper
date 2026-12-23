import { Buffer } from 'node:buffer';
import { encode } from '../../util/tlv.js';
import { decodeBase64Fields, decodeFields, listField, readEnum, readUInt8, readUUID, requiredField, writeUInt8, writeUUID } from './tlvFields.js';
const CameraZonesTypes = {
    ZONE_DATA_VERSION: 0x01,
    ZONE_DATA: 0x02,
};
const ZoneDataTypes = {
    METHOD: 0x01,
    POLYGONS: 0x03,
};
const PolygonTypes = {
    IDENTIFIER: 0x01,
    VERTICES: 0x03,
};
// The Zone Data version the spec has implementations write, and the only one whose Zone Data layout it defines.
export const ZONE_DATA_VERSION = 2;
// A vertex is two little-endian uint16 coordinates.
const VERTEX_LENGTH = 4;
/**
 * How the zones of a Zone Data entry form its region of interest. A plugin reads it through `api.hap`, as in `hap.CameraZoneApplicationMethod.NORMAL`.
 * @enum
 * @group Camera
 */
export const CameraZoneApplicationMethod = {
    /**
     * The union of the zones' interiors forms the region of interest.
     */
    NORMAL: 1,
    /**
     * The intersection of the zones' exteriors forms the region of interest.
     */
    INVERTED: 2,
};
const CAMERA_ZONE_APPLICATION_METHOD_VALUES = new Set(Object.values(CameraZoneApplicationMethod));
function writeVertices(vertices) {
    const buffer = Buffer.alloc(vertices.length * VERTEX_LENGTH);
    for (const [index, [x, y]] of vertices.entries()) {
        buffer.writeUInt16LE(x, index * VERTEX_LENGTH);
        buffer.writeUInt16LE(y, index * VERTEX_LENGTH + 2);
    }
    return buffer;
}
function readVertices(field) {
    if (field.value.length % VERTEX_LENGTH !== 0) {
        throw new RangeError(`The length of the ${field.name} field, ${field.value.length}, is not a whole number of four-byte vertices.`);
    }
    const vertices = [];
    for (let offset = 0; offset < field.value.length; offset += VERTEX_LENGTH) {
        vertices.push([
            field.value.readUInt16LE(offset),
            field.value.readUInt16LE(offset + 2),
        ]);
    }
    return vertices;
}
function encodePolygon(polygon) {
    return encode(PolygonTypes.IDENTIFIER, writeUUID(polygon.identifier, 'Identifier'), PolygonTypes.VERTICES, writeVertices(polygon.vertices));
}
function decodePolygon(buffer) {
    const fields = decodeFields(buffer);
    return {
        identifier: readUUID(requiredField(fields, PolygonTypes.IDENTIFIER, 'Identifier')),
        vertices: readVertices(requiredField(fields, PolygonTypes.VERTICES, 'Vertices')),
    };
}
function encodeZoneData(zoneData) {
    return encode(ZoneDataTypes.METHOD, writeUInt8(zoneData.method), ZoneDataTypes.POLYGONS, zoneData.polygons.map(encodePolygon));
}
function decodeZoneData(buffer) {
    const fields = decodeFields(buffer);
    return {
        method: readEnum(requiredField(fields, ZoneDataTypes.METHOD, 'Method'), CAMERA_ZONE_APPLICATION_METHOD_VALUES),
        polygons: listField(fields, ZoneDataTypes.POLYGONS).map(decodePolygon),
    };
}
/**
 * Encodes a Camera Zones value.
 * @param payload - The value's model.
 * @returns The base64 characteristic value.
 */
export function encodeCameraZones(payload) {
    return encode(CameraZonesTypes.ZONE_DATA_VERSION, writeUInt8(payload.zoneDataVersion), CameraZonesTypes.ZONE_DATA, payload.zoneData.map(encodeZoneData)).toString('base64');
}
/**
 * Decodes a Camera Zones value, refusing a Zone Data version other than 2, since the version decides how the Zone Data reads.
 * @param value - The base64 characteristic value.
 * @returns The value's model.
 */
export function decodeCameraZones(value) {
    const fields = decodeBase64Fields(value);
    const zoneDataVersion = readUInt8(requiredField(fields, CameraZonesTypes.ZONE_DATA_VERSION, 'Zone Data Version'));
    if (zoneDataVersion !== ZONE_DATA_VERSION) {
        throw new RangeError(`The Zone Data Version field holds ${zoneDataVersion}, but only version ${ZONE_DATA_VERSION} is read.`);
    }
    return {
        zoneDataVersion,
        zoneData: listField(fields, CameraZonesTypes.ZONE_DATA).map(decodeZoneData),
    };
}
//# sourceMappingURL=zones.js.map