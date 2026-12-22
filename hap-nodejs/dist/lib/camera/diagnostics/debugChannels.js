import { channel, subscribe } from 'node:diagnostics_channel';
import { inspect } from 'node:util';
import createDebug from 'debug';
/* The debug output of a camera with the camera capabilities block: every line that is not a problem is a debug event on a channel of
 * `node:diagnostics_channel` named exactly as its debug name, shared by every camera, each event carrying its camera's accessory UUID. The one list of
 * names below serves the channels and the DEBUG setting alike. A name a user turns on is the channel a tool subscribes to.
 *
 * A printer writes each event's sentence through the debug package under its channel's name, attached once, as the library loads, for each name the DEBUG
 * setting turns on then. The setting is read once, as the debug package itself reads it, and a later `enable` of the debug package turns on no camera name.
 * werift's own output keeps its own switch, in `werift.ts`.
 */
export const DEBUG_NAMES = [
    'HAP-NodeJS:Camera:BufferRecorder',
    'HAP-NodeJS:Camera:CMAFRecording',
    'HAP-NodeJS:Camera:Controller',
    'HAP-NodeJS:Camera:Ingest',
    'HAP-NodeJS:Camera:MultiTier',
    'HAP-NodeJS:Camera:Recording',
    'HAP-NodeJS:Camera:RecordingManagement',
    'HAP-NodeJS:Camera:ServedRecording',
    'HAP-NodeJS:Camera:Tier',
    'HAP-NodeJS:Camera:WebRTC',
    'HAP-NodeJS:Camera:WebRTC:engine',
    'HAP-NodeJS:RecordingProvisioning',
];
// The key of the process's registry of the names a printer writes, a key of the process rather than of this module: every copy of the library loaded
// in one process reads the one registry.
const PRINTED_NAMES = Symbol.for('HAP-NodeJS:Camera:DebugPrinters');
/**
 * The channel of one debug name.
 * @param name - The debug name.
 * @returns The channel named exactly as the debug name.
 */
export function debugChannel(name) {
    return channel(name);
}
/**
 * A value as a debug event's sentence shows it, the form the debug package's `%o` writes with its colors off: inspected, each line trimmed and the lines
 * joined by a space. An array long enough for inspect to break over several lines stays on one.
 * @param value - The value.
 * @returns The value's text.
 */
export function inspectInline(value) {
    return inspect(value).split('\n').map(line => line.trim()).join(' ');
}
/**
 * Attaches the printer of each debug name the DEBUG setting turns on and the process's registry does not yet hold. A channel's name is the process's, which is why the
 * registry, kept on `globalThis`, lets a second copy of the library loaded in the same process, or a second call, attach no second printer, and each line
 * prints once. A name joins the registry once and never leaves it, as its printer is never removed. Each printer hands the debug package the sentence as an
 * argument of `%s`, and a `%` in a sentence prints as itself.
 */
export function attachDebugPrinters() {
    const registry = globalThis;
    const printed = registry[PRINTED_NAMES] ??= new Set();
    for (const name of DEBUG_NAMES) {
        if (!createDebug.enabled(name) || printed.has(name)) {
            continue;
        }
        const write = createDebug(name);
        printed.add(name);
        subscribe(name, (event) => {
            write('%s', event.sentence);
        });
    }
}
attachDebugPrinters();
//# sourceMappingURL=debugChannels.js.map