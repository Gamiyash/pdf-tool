/**
 * Persistence for the conversation memory and document events (docs/CONTEXT_PLAN.md §3.2–3.4).
 *
 * All writes are single atomic updates on the conversation document:
 *   - casMemory: compare-and-set on memory.watermark (two compactions → one wins);
 *   - setLastCall / appendDocEvent: update pipelines, so they never overwrite a concurrent write.
 * Writes go through the native collection: no mongoose casting of the Mixed `memory`, and no
 * `updatedAt` bump (memory bookkeeping must not reorder the user's conversation list).
 */
import { Types } from 'mongoose';
import Conversation from '../models/conversation.model';
import Message from '../models/message.model';
import { loggerUtil } from '../utils/logger.util';
import { SECTION_KEYS, getContextLimits, type ConversationMemory, type DocEvent, type WindowMessage } from './types';
import { emptyMemory, fromLegacy, normalizeMemory } from './summary';

const toOid = (id: unknown): Types.ObjectId | null => {
    const s = String(id ?? '');
    return /^[0-9a-fA-F]{24}$/.test(s) ? new Types.ObjectId(s) : null;
};

/** A memory that holds nothing but (maybe) lastCall — e.g. created by setLastCall before any compaction. */
const isPristine = (m: ConversationMemory): boolean =>
    m.watermark === null && m.summarizedCount === 0 && SECTION_KEYS.every(k => m.sections[k].length === 0);

const normalizeEvent = (e: any): DocEvent => {
    const out: DocEvent = { at: new Date(e.at), version: Number(e.version), author: e.author, kind: e.kind, text: String(e.text ?? '') };
    if (e.changed !== undefined && e.changed !== null) out.changed = Number(e.changed);
    if (e.lastAt) out.lastAt = new Date(e.lastAt);
    return out;
};

export class MemoryStore {
    /**
     * Reads conversation.memory + docEvents. If memory is null (or pristine) but legacy compactedMemory exists:
     * migrate with fromLegacy (watermark = _id of the message at index compactedMessageCount-1 in (createdAt,_id)
     * order) and persist via casMemory(expected null). Returns null if the conversation does not exist.
     * No memory and no legacy → emptyMemory() (not persisted until first compaction).
     */
    async load(conversationId: string): Promise<{ memory: ConversationMemory; docEvents: DocEvent[] } | null> {
        const cid = toOid(conversationId);
        if (!cid) return null;
        const conv = await Conversation.collection.findOne(
            { _id: cid },
            { projection: { memory: 1, docEvents: 1, compactedMemory: 1, compactedMessageCount: 1 } },
        );
        if (!conv) return null;
        const docEvents = Array.isArray(conv.docEvents) ? conv.docEvents.map(normalizeEvent) : [];
        const stored = conv.memory && typeof conv.memory === 'object' ? normalizeMemory(conv.memory) : null;

        const legacy = typeof conv.compactedMemory === 'string' ? conv.compactedMemory.trim() : '';
        if ((!stored || isPristine(stored)) && legacy) {
            const migrated = await this.migrateLegacy(cid, legacy, Number(conv.compactedMessageCount) || 0, stored);
            if (migrated) return { memory: migrated, docEvents };
        }
        return { memory: stored ?? emptyMemory(), docEvents };
    }

    private async migrateLegacy(cid: Types.ObjectId, legacy: string, count: number, stored: ConversationMemory | null): Promise<ConversationMemory | null> {
        let watermark: string | null = null;
        let covered = 0;
        if (count > 0) {
            const [atIndex] = await Message.collection
                .find({ conversationId: cid }, { projection: { _id: 1 } })
                .sort({ createdAt: 1, _id: 1 }).skip(count - 1).limit(1).toArray();
            if (atIndex) {
                watermark = String(atIndex._id);
                covered = count;
            } else {
                // The legacy count is past the end: everything that exists is covered.
                const [last] = await Message.collection
                    .find({ conversationId: cid }, { projection: { _id: 1 } })
                    .sort({ createdAt: -1, _id: -1 }).limit(1).toArray();
                if (last) {
                    watermark = String(last._id);
                    covered = await Message.collection.countDocuments({ conversationId: cid });
                }
            }
        }
        const memory = fromLegacy(legacy, watermark, covered);
        if (stored?.lastCall) memory.lastCall = stored.lastCall;
        const ok = await this.casMemory(String(cid), null, memory);
        loggerUtil.info('Context memory migrated from legacy summary', {
            conversationId: String(cid), items: memory.sections.facts.length, watermark, summarizedCount: covered, written: ok,
        });
        if (ok) return memory;
        // Another writer got there first: use what is stored now.
        const now = await Conversation.collection.findOne({ _id: cid }, { projection: { memory: 1 } });
        return now?.memory ? normalizeMemory(now.memory) : null;
    }

    /**
     * All messages with (createdAt,_id) strictly after the watermark message, oldest first, lean, capped at
     * limits.WINDOW_MAX_MESSAGES + 1 (so callers can detect overflow). watermark null → from the start.
     * On overflow, `end` picks which side is returned: 'oldest' (default, compactor) or 'newest' (context build).
     * Either way the result is in oldest-first order.
     */
    async getWindow(conversationId: string, watermark: string | null, end: 'oldest' | 'newest' = 'oldest'): Promise<WindowMessage[]> {
        const cid = toOid(conversationId);
        if (!cid) return [];
        const limits = getContextLimits();
        const filter: Record<string, unknown> = { conversationId: cid, role: { $in: ['user', 'assistant'] } };
        if (watermark !== null && watermark !== undefined) {
            const wid = toOid(watermark);
            if (!wid) {
                loggerUtil.warn('Context memory: invalid watermark, reading the window from the start', { conversationId, watermark });
            } else {
                const wm = await Message.findById(wid).select('createdAt').lean().exec();
                if (wm?.createdAt) {
                    filter.$or = [{ createdAt: { $gt: wm.createdAt } }, { createdAt: wm.createdAt, _id: { $gt: wid } }];
                } else {
                    // Watermark message is gone: ObjectIds grow with insertion time, so _id order is the best fallback.
                    loggerUtil.warn('Context memory: watermark message not found, using _id order', { conversationId, watermark });
                    filter._id = { $gt: wid };
                }
            }
        }
        // 'oldest' (compactor): the oldest messages after the watermark, so a fold never skips unread ones.
        // 'newest' (context build): the newest ones, so a lagging compaction can never hide the latest turns.
        const dir = end === 'newest' ? -1 : 1;
        const rows = await Message.find(filter)
            .sort({ createdAt: dir, _id: dir })
            .limit(limits.WINDOW_MAX_MESSAGES + 1)
            .lean()
            .exec();
        if (end === 'newest') rows.reverse();
        return rows as unknown as WindowMessage[];
    }

    /**
     * Compare-and-set: writes `next` only if the stored memory.watermark still equals expectedWatermark
     * (null matches null/missing memory). Returns true if written. A lastCall already stored is kept
     * (it is never older than the one `next` was built from).
     */
    async casMemory(conversationId: string, expectedWatermark: string | null, next: ConversationMemory): Promise<boolean> {
        const cid = toOid(conversationId);
        if (!cid) return false;
        const { lastCall, ...rest } = next;
        // Store the caller's timestamp, so the object the caller keeps equals what is persisted.
        const doc = { ...rest, updatedAt: next.updatedAt instanceof Date ? next.updatedAt : new Date() };
        const res = await Conversation.collection.updateOne(
            { _id: cid, 'memory.watermark': expectedWatermark ?? null },
            [{
                $set: {
                    memory: {
                        $mergeObjects: [
                            { $literal: doc },
                            {
                                $cond: [
                                    { $eq: [{ $type: '$memory.lastCall' }, 'object'] },
                                    { lastCall: '$memory.lastCall' },
                                    { $literal: lastCall ? { lastCall } : {} },
                                ],
                            },
                        ],
                    },
                },
            }],
        );
        return res.matchedCount === 1;
    }

    /**
     * Stores memory.lastCall without touching other memory fields (creates emptyMemory with lastCall if
     * memory is null). One atomic pipeline update: cannot overwrite a concurrent compaction's sections.
     */
    async setLastCall(conversationId: string, lastCall: NonNullable<ConversationMemory['lastCall']>): Promise<void> {
        const cid = toOid(conversationId);
        if (!cid) return;
        const lc = {
            promptTokens: Number(lastCall.promptTokens),
            totalEstimate: Number(lastCall.totalEstimate),
            windowEstimate: Number(lastCall.windowEstimate),
            at: new Date(lastCall.at ?? Date.now()),
        };
        await Conversation.collection.updateOne({ _id: cid }, [{
            $set: {
                memory: {
                    $cond: [
                        { $eq: [{ $type: '$memory' }, 'object'] },
                        { $mergeObjects: ['$memory', { lastCall: { $literal: lc } }] },
                        { $literal: { ...emptyMemory(), lastCall: lc } },
                    ],
                },
            },
        }]);
    }

    /**
     * Appends an event; a user_edit within limits.USER_EDIT_COALESCE_MS of the last event when that last
     * event is a user_edit of the same version replaces it (updated at/text). Keeps the newest DOC_EVENTS_KEEP.
     * One atomic pipeline update (concurrent appends never lose events).
     */
    async appendDocEvent(conversationId: string, ev: DocEvent): Promise<void> {
        const cid = toOid(conversationId);
        if (!cid) return;
        const limits = getContextLimits();
        const keep = Math.max(1, limits.DOC_EVENTS_KEEP);
        const e: DocEvent = { at: new Date(ev.at ?? Date.now()), version: Number(ev.version), author: ev.author, kind: ev.kind, text: String(ev.text ?? '') };
        if (ev.changed !== undefined && ev.changed !== null) e.changed = Number(ev.changed);

        const { at: _first, ...rest } = e;
        const merged = { ...rest, lastAt: e.at };
        const arr = { $ifNull: ['$docEvents', []] };
        const coalesce = e.kind === 'user_edit'
            ? {
                $and: [
                    { $gt: [{ $size: '$$arr' }, 0] },
                    { $eq: ['$$last.kind', 'user_edit'] },
                    { $eq: ['$$last.version', e.version] },
                    { $eq: [{ $type: '$$last.at' }, 'date'] },
                    // measured from the newest save already merged (lastAt), so one editing session stays one event
                    { $lte: [{ $abs: { $subtract: [{ $literal: e.at }, { $ifNull: ['$$last.lastAt', '$$last.at'] }] } }, limits.USER_EDIT_COALESCE_MS] },
                ],
            }
            : false;
        await Conversation.collection.updateOne({ _id: cid }, [{
            $set: {
                docEvents: {
                    $let: {
                        vars: { arr, last: { $arrayElemAt: [arr, -1] } },
                        in: {
                            $slice: [
                                {
                                    $cond: [
                                        coalesce,
                                        {
                                            $concatArrays: [
                                                // all but the last element ($slice needs a positive count)
                                                { $cond: [{ $gt: [{ $size: '$$arr' }, 1] }, { $slice: ['$$arr', { $subtract: [{ $size: '$$arr' }, 1] }] }, []] },
                                                // keep the FIRST save's `at` (event stays where the session began in the
                                                // timeline); the newest save time goes to lastAt
                                                [{ $mergeObjects: ['$$last', { $literal: merged }] }],
                                            ],
                                        },
                                        { $concatArrays: ['$$arr', [{ $literal: e }]] },
                                    ],
                                },
                                -keep,
                            ],
                        },
                    },
                },
            },
        }]);
    }
}

export const memoryStore = new MemoryStore();
