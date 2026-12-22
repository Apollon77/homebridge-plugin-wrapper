import { nounFor } from '../../util/counted.js';
import { isThenable } from '../../util/promise-utils.js';
import { HandleScope } from './HandleScope.js';
/**
 * One talker's talkback, a session's at home and a viewer's from away: the plugin's sink, started at the talkback's first packet with the talker the
 * plugin registers on what it makes for it, and every write to the sink guarded. A sink's failure is the sink's and the session goes on. Every path
 * that hands a talker's talkback to a plugin writes through one.
 *
 * The talker is a frozen object of its own, carrying the sensor's UUID and `use` and `defer`, which forward to the talkback's scope and reach nothing else
 * of the talkback. The scope is released once, at the talkback's end, by whichever comes first of the session's end and the talkback's own, and at a
 * decline: what the plugin registered is released at every end. The sink is unset until the first write, then the delegate's sink, kept for writing
 * alone, and closed once the delegate declined talkback or the talkback ended, after which every write is dropped. The writes that throw or reject are
 * counted: the first is a plugin-failure problem as it happens and the rest one problem, raised as the session's end or the talkback's own comes,
 * whichever first. A flood raises no problem per packet. A rejection that settles after that closing problem joins none, and one that is the
 * talkback's first failure is reported then.
 */
export class SessionTalkback {
    defer;
    ended;
    reporter;
    sensorUUID;
    session;
    start;
    // What each failure of the talkback concerns: the sensor and the session.
    fields;
    // What the plugin registered on the talker, released at the talkback's end and at a decline under the talker's own sentence.
    scope;
    sink;
    failedWrites = 0;
    // Counts one failed write and reports the talkback's first as a plugin-failure problem, for a write that threw and for the rejection of a promise one
    // returned alike. It is allocated once with the talkback, and a rejection is handed to it with no closure made per packet.
    writeFailed = (error) => {
        if (++this.failedWrites === 1) {
            this.reporter.failure('plugin-failure', 'TalkbackSink failed to write a packet', error, this.fields);
        }
    };
    /**
     * Makes a session's talkback, holding no sink until its first write.
     * @param options - The talkback's options.
     */
    constructor(options) {
        this.defer = options.defer;
        this.ended = options.ended;
        this.reporter = options.reporter;
        this.sensorUUID = options.sensorUUID;
        this.session = options.session;
        this.start = options.start;
        this.fields = { sensorUUID: options.sensorUUID, sessionIdentifier: options.sessionIdentifier };
        this.scope = new HandleScope(`MultiTierStreamingDelegate failed to end the talkback of ${options.session}`, options.reporter, this.fields);
    }
    /**
     * Whether the delegate declined talkback or the talkback ended: a caller drops a talkback packet before any work on it.
     */
    get closed() {
        return this.sink === null;
    }
    /**
     * Hands one talkback packet to the sink, starting the sink at the first, and writes nothing once the talkback is closed. The sink's write is plugin code
     * running inside a listener, where a throw or a rejection no handler takes would end the process, which is why it is guarded, and the rejection of a promise it
     * returns is guarded as a throw is.
     * @param packet - The packet, in a buffer the sink may keep.
     * @returns Whether the packet was handed to the sink's `write`, a write that throws or rejects among them: false once the talkback is closed and for the
     * write whose start the delegate declined.
     */
    write(packet) {
        if (this.sink === null) {
            return false;
        }
        const sink = this.sink ?? this.startSink();
        if (!sink) {
            return false;
        }
        try {
            const written = sink.write(packet);
            if (isThenable(written)) {
                written.then(undefined, this.writeFailed);
            }
        }
        catch (error) {
            this.writeFailed(error);
        }
        return true;
    }
    /**
     * Ends the talkback: the talkback is closed, which means a later write starts nothing, and what the plugin registered on the talker is released, a throw or a
     * rejection of a cleanup reported under the talker's sentence as a plugin-failure problem. A second call does nothing, and the session's teardown runs
     * this same end. The talker's registrations are released once, by whichever comes first.
     */
    end() {
        this.sink = null;
        this.scope.release();
    }
    /**
     * Reports, as the session's end or the talkback's own comes, whichever first, the one plugin-failure problem for the failed writes past the talkback's
     * first, which was reported as it happened.
     */
    logFailedWrites() {
        const failed = this.failedWrites - 1;
        if (failed > 0) {
            this.pluginFailed(`TalkbackSink failed ${failed} more ${nounFor(failed, 'write')} before ${this.session} ended.`);
        }
    }
    /* Asks the delegate for the sink at the talkback's first packet, with the talker made for it. Every answer that is no sink declines talkback at the one
     * end after the call, which releases what the call registered: an answer of nothing, a throw, an answer whose `then` cannot be read, a promise and an
     * answer with no `write` function. A promise is not awaited and never read as the talkback's sink. What it resolves to is never written, and what its
     * function registers after the decline is released as it is registered, the scope being released by then. The call is plugin code that can end the
     * session, which is why the exit is read again once it returns: an exit begun inside the call has the session's stack disposing already, and the talkback ends at
     * once and the sink is written nothing. Otherwise the talkback's end stands on the stack above everything registered before it: every path that ends
     * the session runs it first, and a talkback its own end reached first releases nothing a second time.
     */
    startSink() {
        const { scope } = this;
        const talker = Object.freeze({
            defer: (release) => scope.defer(release),
            sensorUUID: this.sensorUUID,
            use: (value) => scope.use(value),
        });
        let sink;
        // The answer's then, and the write of an answer that is no thenable, are read inside the call the reporter's guard runs: a getter that throws is
        // reported as the call's plugin-failure problem and declines talkback. A promise is handed back to the guard, which reports its rejection.
        this.reporter.guard('plugin-failure', () => {
            const answer = this.start(talker);
            if (isThenable(answer)) {
                this.pluginFailed(`MultiTierStreamingDelegate answered talkbackStarted with a promise rather than a sink, and talkback is declined for ${this.session}.`);
                return answer;
            }
            if (answer && (typeof answer.write !== 'function')) {
                this.pluginFailed(`MultiTierStreamingDelegate answered talkbackStarted with a sink that has no write function, and talkback is declined for ${this.session}.`);
            }
            else {
                sink = answer;
            }
            return undefined;
        }, 'MultiTierStreamingDelegate failed to start talkback', this.fields);
        if (!sink) {
            this.end();
            return null;
        }
        this.sink = sink;
        if (this.ended()) {
            this.end();
            return null;
        }
        this.defer(() => this.end());
        return sink;
    }
    // Reports a failure of the plugin's that carries no thrown value, its sink's or its start's, at the level the console errs at.
    pluginFailed(sentence) {
        this.reporter.problem({
            ...this.fields,
            kind: 'plugin-failure',
            level: 'error',
            sentence,
        });
    }
}
//# sourceMappingURL=SessionTalkback.js.map