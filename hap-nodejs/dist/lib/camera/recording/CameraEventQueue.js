import { CameraBufferEventType, CMAFError } from '../capabilities/cameraBuffer.js';
import { debugChannel } from '../diagnostics/debugChannels.js';
const RECORDING_DEBUG = debugChannel('HAP-NodeJS:Camera:Recording');
/**
 * The most events the queue holds before it drops the oldest.
 */
export const EVENT_QUEUE_CAPACITY = 256;
/**
 * How far past a restored high-water mark the counter starts, which is why a crash between saves of the mark never reuses a sequence number.
 */
export const SKIP_AHEAD = 2n ** 16n;
// The serial-number space of Buffer Event Sequence Number, a uint32 characteristic.
const CHARACTERISTIC_BITS = 32;
const CHARACTERISTIC_RANGE = 2n ** 32n;
/**
 * The camera event queue: in memory, bounded, and delivered at least once. One bigint counter numbers every event, the uint32 characteristic shows its low 32
 * bits, and a sequence number read from the characteristic is lifted back to the counter's range by serial-number arithmetic. A wrap never reorders
 * events. A query never removes an event, only an acknowledgement covering its number does, and a query is inclusive, because a hub deduplicates by sequence
 * number and a duplicate is always preferred over a loss.
 *
 * When the queue is full it drops the oldest events and surfaces the loss as one Out of Resources CMAF error per overflow episode, kept while its
 * episode is open, rather than a problem: a hub may never read the queue, and overflow is a working camera's normal state. The queue does no storage
 * and no notification: its owner persists {@link sequenceNumber} as the high-water mark, hands it back as the restored mark, and notifies the
 * characteristic with {@link characteristicValue}.
 */
export class CameraEventQueue {
    capacity;
    reporter;
    counter;
    // The queued events in ascending sequence order, each frozen when it is numbered.
    events = [];
    // The open overflow episode's error event, which no later drop removes, or undefined when no episode is open.
    episodeError;
    /**
     * @param options - The queue's capacity, {@link EVENT_QUEUE_CAPACITY} by default, its camera's reporter, and the high-water mark its owner restored, if any.
     * @param options.capacity - The most events the queue holds, an integer of at least 2.
     * @param options.reporter - The camera's reporter, through which an overflow writes its debug event.
     * @param options.restoredMark - The counter's last persisted value.
     */
    constructor({ capacity = EVENT_QUEUE_CAPACITY, reporter, restoredMark }) {
        // An overflow keeps room for its error event and the event that caused it.
        if (!Number.isInteger(capacity) || capacity < 2) {
            throw new RangeError(`The camera event queue's capacity must be an integer of at least 2, got ${capacity}.`);
        }
        if (restoredMark !== undefined && restoredMark < 0n) {
            throw new RangeError(`The camera event queue's restored mark must not be negative, got ${restoredMark}.`);
        }
        this.capacity = capacity;
        this.reporter = reporter;
        this.counter = restoredMark === undefined
            ? 0n
            : restoredMark + SKIP_AHEAD;
    }
    /**
     * The sequence number of the latest event, the high-water mark the queue's owner persists.
     */
    get sequenceNumber() {
        return this.counter;
    }
    /**
     * The value of Buffer Event Sequence Number: the counter's low 32 bits.
     */
    get characteristicValue() {
        return Number(BigInt.asUintN(CHARACTERISTIC_BITS, this.counter));
    }
    /**
     * Numbers an event and queues it, dropping the oldest events when the queue is full.
     * @param event - The event.
     * @returns The event's sequence number.
     */
    enqueue(event) {
        if (this.events.length >= this.capacity) {
            this.overflow();
        }
        return this.store(event).sequenceNumber;
    }
    /**
     * The queued events numbered at or after a sequence number, in order. Nothing is removed.
     * @param sequenceNumber - The first sequence number wanted, as read from the event TLVs or the characteristic.
     * @param limit - The most events answered, or 0 for every one.
     * @returns The events, each frozen.
     */
    query(sequenceNumber, limit = 0n) {
        const from = this.lift(sequenceNumber);
        const found = this.events.filter(event => event.sequenceNumber >= from);
        return limit > 0n && limit < BigInt(found.length)
            ? found.slice(0, Number(limit))
            : found;
    }
    /**
     * Removes the queued events numbered at or before a sequence number, which closes an open overflow episode once the queue has room again.
     * @param sequenceNumber - The last sequence number acknowledged.
     */
    acknowledge(sequenceNumber) {
        const through = this.lift(sequenceNumber);
        const kept = this.events.findIndex(event => event.sequenceNumber > through);
        this.events.splice(0, kept === -1
            ? this.events.length
            : kept);
        if (this.episodeError !== undefined && this.events.length < this.capacity) {
            this.episodeError = undefined;
        }
    }
    // Makes room for one more event in a full queue. An episode opens by dropping the oldest events until there is room for its error event and the event
    // that overflowed, and queuing the error; within an open episode the oldest event other than that error drops.
    overflow() {
        if (this.episodeError !== undefined) {
            this.events.splice(this.events[0] === this.episodeError
                ? 1
                : 0, 1);
            return;
        }
        const dropped = this.events.length - (this.capacity - 2);
        this.events.splice(0, dropped);
        this.episodeError = this.store({ cmafError: CMAFError.OUT_OF_RESOURCES, cmafSessionID: 0n, type: CameraBufferEventType.CMAF_ERROR });
        this.reporter.debug(RECORDING_DEBUG, 'queue-overflowed', () => {
            const sequenceNumber = String(this.counter);
            return {
                dropped,
                sentence: `The camera event queue was full: it dropped its ${dropped} oldest events and queued Out of Resources as event ${sequenceNumber}.`,
                sequenceNumber,
            };
        });
    }
    store(event) {
        this.counter++;
        const numbered = Object.freeze({ ...event, sequenceNumber: this.counter });
        this.events.push(numbered);
        return numbered;
    }
    // The full sequence number a value names. A value of 2^32 or more is a full number already, and below 2^32 on a counter that has not wrapped it is one
    // too; otherwise it is the characteristic's low 32 bits, read as the number nearest the counter with those bits, RFC 1982 serial arithmetic.
    lift(sequenceNumber) {
        if (sequenceNumber >= CHARACTERISTIC_RANGE || this.counter < CHARACTERISTIC_RANGE) {
            return sequenceNumber;
        }
        return this.counter + BigInt.asIntN(CHARACTERISTIC_BITS, sequenceNumber - BigInt.asUintN(CHARACTERISTIC_BITS, this.counter));
    }
}
//# sourceMappingURL=CameraEventQueue.js.map