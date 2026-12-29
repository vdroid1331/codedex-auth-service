import { type AuditEntry, type AuditLogRow } from 'codedex-shared/contracts';
import { Types } from 'mongoose';

import { AuditLogs, Users } from './models';

export type AuditQuery = { actorId?: string, action?: string, target?: string, from?: string, to?: string };

const escapeRegex = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

export function toAuditFilter({ actorId, action, target, from, to }: AuditQuery) {
    return {
        ...(actorId && { actorId }),
        // "problem" finds everything that starts with it, such as problem.publish
        ...(action && { action: { $regex: `^${escapeRegex(action)}` } }),
        ...(target && { target }),
        ...((from || to) && { at: { ...(from && { $gte: new Date(from) }), ...(to && { $lt: new Date(to) }) } })
    };
}

export const recordAction = (entry: AuditEntry) => AuditLogs.create(entry);

type Row = { _id: Types.ObjectId, actorId: string, action: string, target: string, before?: unknown, after?: unknown, ip?: string | null, at: Date };

const toRow = ({ _id, ip, at, ...entry }: Row, names: Map<string, string>): AuditLogRow => ({
    id: String(_id),
    actorId: entry.actorId, actorName: names.get(entry.actorId),
    action: entry.action, target: entry.target, before: entry.before, after: entry.after,
    ip: ip ?? undefined, at: at.toISOString()
});

export async function namesOf(ids: string[]) {
    const users = await Users.find({ _id: { $in: [...new Set(ids)].filter(id => /^[0-9a-f]{24}$/.test(id)) } }).select('username').lean();
    return new Map(users.map(user => [String(user._id), user.username]));
}

/** One page, newest first. */
export async function listActions(query: AuditQuery, { page, limit }: { page: number, limit: number }) {
    const filter = toAuditFilter(query);
    const [rows, total] = await Promise.all([
        AuditLogs.find(filter).sort({ at: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean<Row[]>(),
        AuditLogs.countDocuments(filter)
    ]);
    const names = await namesOf(rows.map(row => row.actorId));
    return { entries: rows.map(row => toRow(row, names)), pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
}

/** Spreadsheets run cells that start with these as formulas. */
const isFormula = (text: string) => /^[=+\-@\t\r]/.test(text);
function toCell(value: unknown) {
    const text = value === undefined || value === null ? '' : typeof value === 'string' ? value : JSON.stringify(value);
    return `"${(isFormula(text) ? `'${text}` : text).replaceAll('"', '""')}"`;
}

/** The whole log as CSV, piece by piece, so that it never has to fit into memory. */
export async function* exportActions(query: AuditQuery) {
    yield 'time,actor id,actor,action,target,before,after,ip\r\n';
    const names = new Map<string, string>();
    for await (const row of AuditLogs.find(toAuditFilter(query)).sort({ at: -1, _id: -1 }).lean<Row[]>().cursor()) {
        if(!names.has(row.actorId)) names.set(row.actorId, (await namesOf([row.actorId])).get(row.actorId) ?? '');
        const { at, actorId, action, target, before, after, ip } = row;
        yield `${[at.toISOString(), actorId, names.get(actorId), action, target, before, after, ip].map(toCell).join(',')}\r\n`;
    }
}
