import { DELEGATE_CALL_TIMEOUT } from '../session/settleWithin.js';
import { TierStandingJoin } from '../TierStandingJoin.js';
import { LONG_GAP_TIME, RECOVERING_GAP_TIME } from '../TierTable.js';
// The clocks of a held tier, its pictures alone moving them on: a running stream that hands over no picture for the stall time has stalled, and an open
// recording is told of a gap at the tier table's long-gap time, or at its recovering gap time once the source is stated reconnecting.
const STALL_TIME = 2 * 1000;
/* The keeper's place in its tier's buffer for one join, from the join to its leave, which holds no keyframe and hands each sample the buffer reads and each
 * trim on to the keeper, with the clock that is the join's own, the stall from its demand's last picture. A leave drops it, which gives its place up and
 * stops its clock: it hears nothing more. A throw from one of its own calls took it off the buffer, which loses the join while the place is not dropped. A
 * later join takes a place of its own, and nothing of an earlier one reaches it.
 */
class KeptPlace {
    // Whether the join's demand has handed the place a picture, which starts the stall clock and lets a reconnect hold the tier.
    running = false;
    stallTimer;
    buffer;
    routes;
    dropped = false;
    constructor(buffer, routes) {
        this.buffer = buffer;
        this.routes = routes;
    }
    taken(sample) {
        this.routes.taken(sample);
    }
    trimmed(sentence) {
        this.routes.trimmed(sentence);
    }
    // A throw from one of the place's own calls took it off the buffer, which the keeper treats as its tier's failure, told as the library's own and losing a
    // join still kept.
    displaced() {
        if (!this.dropped) {
            this.routes.displaced();
        }
    }
    drop() {
        this.dropped = true;
        clearTimeout(this.stallTimer);
        this.buffer.givePlaceUp(this);
    }
}
/**
 * The library's own hold of one video tier, the one keeper of its tier, kept for as long as any of its reasons stands: raised for its first reason, it
 * joins the tier through the table with no consumer, with a holder that carries no connection, which raises the tier's demand and calls
 * `tierDemandStarted` when the tier has none, stating the reason that demand's stream reads from the reasons standing at that join, `'recording'` while the
 * recording reason stands on a keeper of no prebuffer and `'keepRunning'` otherwise, and reads its clocks from a place of its own in the tier's buffer,
 * which holds no keyframe; released from its last, it leaves the demand, which ends with its last join as any demand does, and every clock it runs
 * stops. The tier's buffer spans the prebuffer while the recording reason stands and nothing otherwise, the head moving at once as the span falls,
 * whatever other reason holds the tier. A closed keeper takes no reason, and once the reasons that stood are released it holds nothing, whatever is
 * raised after.
 *
 * The keeper holds its tier through a {@link TierStandingJoin} that leads its tier's ask schedule. A start still pending is waited on by that join, with no
 * bound of the keeper's own: the start's own bound, `DELEGATE_CALL_TIMEOUT` counted once from its call whoever joined it, withdraws a start that never
 * settles, the hold among the joins it refuses, and a join onto a demand whose start is pending already is refused at that bound and not at one counted
 * from the join. An answer read after a release does nothing: a release while the start is pending is no failure, and neither is the withdrawal of the
 * hold's own demand that a reset or a removal makes through the table.
 *
 * The keeper's clocks read pictures alone, a sound moving none of them on, and none runs while the hold's demand has handed it no picture: the demand
 * holds its own stream to its first-sample bound and its gaps, whoever holds it, and ends a stream that misses them, the keeper ending none. Once the
 * hold runs, its stall counts from its demand's last picture, and a stall opens an outage. The long-gap time from the last picture the keeper read tells
 * an open recording of the gap, whatever the demand does meanwhile, and the keeper reads each picture ahead of its demand, which is why at the deadline
 * they share it tells of the gap before the demand ends. A source stated reconnecting stops a running hold's stall clock and moves the gap to the
 * recovering gap time, once, until the next picture sets each clock back: a reconnect within that time raises no problem. A failure, the stream's own, a
 * silence its demand ends it for, the reader's refusal, a start refused or cut at its bound, or a throw from its place's own call, opens an outage, loses
 * the join and asks again, the failed join released in a later turn than the failure's route. Neither empties the tier's buffer, which viewers read too:
 * the buffer empties as its demand leaves the tier. Its place raises one `buffer-trimmed` for each episode of trims of the tier's buffer, and a tier no
 * keeper holds raises none.
 *
 * An outage ends at the tier's next picture and raises at most one `tier-stalled` and one `tier-failed`, and one `tier-resumed` as it ends: a camera
 * that stays down is told of once however many asks it takes, as its demands tell its silence once. Each ask is a fresh join in a round of the tier's
 * one ask, which every holder that lost the tier waits on: its wait doubles from a second to its longest once a round, whoever lost, and stays there, and
 * the keeper joins first in each round it waits in, which means the demand a round raises states the keeper's reason. The wait starts over at each
 * keyframe picture the tier's demand takes and at each {@link TierKeeper.raiseNow}, the entry a recording's open makes, which runs at once a round the
 * keeper waits on. An ask that finds the tier's demand failed while other holders keep it releases its join, waits for that demand to leave the tier, its
 * registrations released first and not awaited, and joins again, with no problem and no wait doubled. A release ends an outage with no problem, cancels
 * every timer of the keeper's own and leaves the tier's schedule, arming no ask, a wait for a failed demand's end among them.
 */
export class TierKeeper {
    options;
    // The reasons that stand, and whether the keeper is closed, which takes no reason more.
    reasons = new Set();
    closed = false;
    // What the keeper holds while it is raised: the tier, the table it joins through and its standing join of the tier.
    target;
    // The place of the join that stands or waits on its start, none from a loss or a leave to the next join.
    place;
    gapTimer;
    // Whether the long-gap clock is moved to the recovering gap time, which the next picture, the gap's telling and a release each set back.
    gapMoved = false;
    // The open outage, with whether it has raised its stall's problem and its failure's.
    outage;
    /**
     * Makes a keeper, which holds nothing until it is raised.
     * @param options - The keeper's options.
     */
    constructor(options) {
        this.options = options;
    }
    /**
     * Adds a reason to hold the tier and raises the hold, which a raise while it is raised leaves as it stands but for the span. A raise whose lookup finds
     * no such tier holds nothing and leaves the keeper unraised, and a closed keeper takes no reason.
     * @param reason - The reason added.
     */
    raise(reason) {
        if (this.closed) {
            return;
        }
        this.reasons.add(reason);
        if (this.target !== undefined) {
            this.target.tier.buffer.span = this.span;
            return;
        }
        const found = this.find();
        if (found === undefined) {
            return;
        }
        const { table, tier } = found;
        const standing = new TierStandingJoin({
            asks: tier.asks,
            failed: (wait, error) => this.waitFailed(wait, error),
            join: holder => this.join(holder),
            leads: true,
            leave: () => this.leave(),
            lost: loss => this.lost(loss),
        });
        this.target = { standing, table, tier };
        tier.buffer.span = this.span;
        standing.start();
    }
    /**
     * Adds a reason to hold the tier as {@link raise} does, and asks for the tier now where the keeper waits to ask again: a recording's open, which must
     * not wait on a retry the hub's own wait outlasts. A closed keeper does nothing. In every state the tier's wait starts over at the first, which gives every
     * open the same retries. Where the keeper is raised and waits on its tier's armed ask, the ask's round runs at once, the keeper joining first, and in every
     * other state the call is {@link raise}: a keeper not raised joins, and a hold that stands, its start pending, its stream running or its wait on a failed
     * demand other holders keep, is left as it stands.
     * @param reason - The reason added.
     */
    raiseNow(reason) {
        if (this.closed) {
            return;
        }
        /* Whether the keeper waits on its tier's armed ask is read, and the tier's wait set back, before the reason is added: a fresh raise whose join is lost in
         * its own turn, a stream failed inside the start or a failed demand no other holder keeps, arms an ask on its tier and doubles the wait before raise
         * returns, and that ask is left to its timer. The ask's round runs in place of its timer, which the round clears, since the round joins once for every
         * member that waits.
         */
        const waited = this.target?.standing.asking === true;
        const tier = this.target?.tier ?? this.find()?.tier;
        tier?.asks.startOver();
        this.raise(reason);
        if (waited) {
            tier?.asks.askNow();
        }
    }
    /**
     * Removes a reason to hold the tier, and releases the hold once no reason stands, doing nothing while it is not raised: every clock stops and the keeper
     * leaves its tier's ask, an open outage ends with no problem, the span of the tier's buffer falls to nothing at once, and the hold's join leaves the tier's
     * demand, whose end empties the buffer. While another reason stands the hold stays, the span falling to nothing at once with the recording reason.
     * @param reason - The reason removed.
     */
    release(reason) {
        this.reasons.delete(reason);
        if ((this.target !== undefined) && (this.reasons.size > 0)) {
            this.target.tier.buffer.span = this.span;
            return;
        }
        this.releaseHold();
    }
    /**
     * Closes the keeper, and no later raise adds a reason, while the reasons that stand keep the hold until each is released.
     */
    close() {
        this.closed = true;
    }
    /**
     * Holds a running tier through its source's reconnect: on a hold whose demand runs, the hold's stall clock stops and the keeper's long-gap clock moves to
     * the recovering gap time from the call, once. A hold not yet running, no hold, or a long-gap clock already moved does nothing. A repeat cannot stretch
     * the wait. The next picture the keeper reads arms the stall clock afresh and sets the long-gap clock back to the long-gap time from that picture, and at
     * the moved clock's end an open recording is told of the gap, the tier's demand, its own clock moved by the same statement, ending in that same moment.
     * A loss during the wait is told and asked for again as any loss is, and the moved clock runs on: an open recording is told of the gap at its end unless
     * a picture comes first.
     */
    sourceRecovering() {
        const { place } = this;
        if ((place?.running !== true) || this.gapMoved) {
            return;
        }
        clearTimeout(place.stallTimer);
        place.stallTimer = undefined;
        clearTimeout(this.gapTimer);
        this.gapTimer = setTimeout(() => this.lapsed(), RECOVERING_GAP_TIME).unref();
        this.gapMoved = true;
    }
    /**
     * Closes the keeper, removes every reason and releases the hold. Safe to call more than once.
     */
    [Symbol.dispose]() {
        this.close();
        this.reasons.clear();
        this.releaseHold();
    }
    // The span of the tier's buffer: the prebuffer while the recording reason stands, and nothing otherwise.
    get span() {
        return this.reasons.has('recording')
            ? this.options.prebuffer
            : 0;
    }
    // The reason the keeper's join states for a demand it raises, read from what the span reads, the recording reason and the prebuffer: 'recording' while
    // the recording reason stands on a keeper of no prebuffer, a tier on demand's, and 'keepRunning' otherwise, a buffered tier's hold among them, since its
    // stream runs whether or not a hub records.
    get demandReason() {
        return (this.reasons.has('recording') && (this.options.prebuffer === 0))
            ? 'recording'
            : 'keepRunning';
    }
    // The tier the keeper holds and the table it joins through, found through the lookup the keeper was handed, or none where the lookup finds no such tier.
    find() {
        const { sensorUUID, tierId, tierTable } = this.options;
        const table = tierTable(sensorUUID);
        const tier = table?.videoTiers.get(tierId);
        return ((table === undefined) || (tier === undefined))
            ? undefined
            : { table, tier };
    }
    // Releases the hold, its standing join ended after the span falls, and does nothing while it is not raised.
    releaseHold() {
        if (this.target === undefined) {
            return;
        }
        const { standing, tier } = this.target;
        this.target = undefined;
        clearTimeout(this.gapTimer);
        this.gapTimer = undefined;
        this.gapMoved = false;
        this.outage = undefined;
        tier.buffer.span = 0;
        standing[Symbol.dispose]();
    }
    // The tier's name in the keeper's problems.
    get tierName() {
        const { sensorUUID, tierId } = this.options;
        return `the video tier ${tierId} of the video sensor "${sensorUUID}"`;
    }
    /* Joins the tier for the standing join with the holder it hands, a place of the join's own in the tier's buffer made and taken first, which is why it
     * reads a sample the plugin writes inside the start of a demand the join raises. Plugin code runs inside the join, and a stream it fails there is lost
     * once the join returns.
     */
    join(holder) {
        const { standing, table, tier } = this.target;
        const place = new KeptPlace(tier.buffer, {
            displaced: () => standing.lose(),
            taken: sample => this.taken(place, sample),
            trimmed: sentence => this.problem('buffer-trimmed', sentence),
        });
        this.place = place;
        tier.buffer.takePlace(place);
        return table.hold(tier, holder, this.demandReason);
    }
    // A join that stops standing gives its place up and stops the place's clock, at a loss, as it waits out a failed demand other holders keep, and at a
    // release.
    leave() {
        this.place?.drop();
        this.place = undefined;
    }
    /* Reads each picture the tier's buffer read, through the join's place, a sound moving nothing on: the place runs from its first, the stall and the gap
     * each count again from this one, and an open outage ends. Each clock is made once and moved on at each picture after, but a long-gap clock moved to the
     * recovering gap time, which is made again at the long-gap time, since a refresh keeps a timer's own duration.
     */
    taken(place, sample) {
        if (sample.track.medium !== 'video') {
            return;
        }
        place.running = true;
        if (place.stallTimer === undefined) {
            place.stallTimer = setTimeout(() => this.stalled(place), STALL_TIME).unref();
        }
        else {
            place.stallTimer.refresh();
        }
        if ((this.gapTimer === undefined) || this.gapMoved) {
            clearTimeout(this.gapTimer);
            this.gapTimer = setTimeout(() => this.lapsed(), LONG_GAP_TIME).unref();
            this.gapMoved = false;
        }
        else {
            this.gapTimer.refresh();
        }
        if (this.outage !== undefined) {
            this.outage = undefined;
            this.problem('tier-resumed', `The stream of ${this.tierName}, which HAP-NodeJS holds, hands over its pictures again.`);
        }
    }
    // A running stream with no picture for the stall time opens an outage, which raises its one `tier-stalled` problem. The stall's clock moves on again at
    // the next picture.
    stalled(place) {
        place.stallTimer = undefined;
        this.outage ??= { failed: false, stalled: false };
        if (!this.outage.stalled) {
            this.outage.stalled = true;
            this.problem('tier-stalled', `The stream of ${this.tierName}, which HAP-NodeJS holds, handed over no picture for ${STALL_TIME / 1000} seconds.`);
        }
    }
    /* The long-gap time, or the recovering gap time it was moved to, passed since the last picture the keeper read: an open recording is told of the gap,
     * and nothing more. The demand holds its own stream to its bounds and ends one that misses them, which reaches the keeper through its join's route as
     * any failure does: at a gap the keeper's clock and the demand's count from the same picture, the keeper's read first, which is why the gap is told
     * before the demand ends.
     */
    lapsed() {
        this.gapTimer = undefined;
        this.gapMoved = false;
        this.options.gap?.();
    }
    /* A join whose tier failed or was refused has been lost and has left, giving its place up, and the outage it opens or holds raises its one `tier-failed`
     * problem, its sentence the loss's own, before the standing join asks for the tier again. The tier's buffer is left to its demand, which empties it as it
     * leaves the tier.
     */
    lost(loss) {
        this.outage ??= { failed: false, stalled: false };
        if (!this.outage.failed) {
            this.outage.failed = true;
            this.problem('tier-failed', `${this.failure(loss)}, and HAP-NodeJS asks for it again.`);
        }
    }
    // What a loss of the held tier was, as its tier-failed problem's sentence opens.
    failure(loss) {
        const { tierName } = this;
        switch (loss) {
            case 'cut':
                return `The start of the stream of ${tierName}, which HAP-NodeJS holds, did not settle within ${DELEGATE_CALL_TIMEOUT / 1000} seconds`;
            case 'failed':
                return `The stream of ${tierName}, which HAP-NodeJS holds, failed`;
            case 'failed-at-join':
                return `The stream of ${tierName}, which HAP-NodeJS holds, had failed when HAP-NodeJS joined it`;
            case 'refused':
                return `The start of the stream of ${tierName}, which HAP-NodeJS holds, was refused`;
            case 'thrown':
                return `HAP-NodeJS's own reading of the camera buffer failed and ended its hold of the stream of ${tierName}`;
        }
    }
    // Raises a problem of the held tier on the camera's channel, at the level the console warns at where nothing subscribes.
    problem(kind, sentence) {
        const { reporter, sensorUUID, tierId } = this.options;
        reporter.problem({
            kind,
            level: 'warning',
            sensorUUID,
            sentence,
            tierId,
        });
    }
    // Reports a wait of the keeper's own that failed as the library's failure on the held tier, its sentence naming the wait, followed by the thrown value as
    // it renders.
    waitFailed(wait, error) {
        const { reporter, sensorUUID, tierId } = this.options;
        const failure = (wait === 'start')
            ? `HAP-NodeJS failed to wait on the start of ${this.tierName} it holds`
            : `HAP-NodeJS failed to wait on the end of the failed stream of ${this.tierName} it holds`;
        reporter.failure('library-failure', failure, error, { sensorUUID, tierId });
    }
}
//# sourceMappingURL=TierKeeper.js.map