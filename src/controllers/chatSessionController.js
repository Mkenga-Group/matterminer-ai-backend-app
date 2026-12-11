// controllers/chatSessionController.js

const { ChatSession } = require('../models');

const DB_UNAVAILABLE_ERRORS = new Set([
    'SequelizeConnectionError',
    'SequelizeConnectionRefusedError',
    'SequelizeHostNotFoundError',
    'SequelizeHostNotReachableError',
    'SequelizeInvalidConnectionError',
    'SequelizeConnectionTimedOutError',
    'SequelizeAccessDeniedError'
]);

/**
 * Safely normalizes stored or incoming metadata into a plain object.
 * Handles MySQL/MariaDB drivers that return JSON columns as strings.
 */
function normalizeMetadata(raw) {
    if (!raw) return {};
    if (typeof raw === 'string') {
        try {
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        } catch {
            return {};
        }
    }
    return typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

/**
 * Merges existing vault metadata with incoming updates while preserving
 * controlled workflow keys and allowing explicit null resets.
 */
function buildMergedMetadata(existingRaw, incomingRaw) {
    const existing = normalizeMetadata(existingRaw);
    const incoming = normalizeMetadata(incomingRaw);

    return {
        ...existing,
        ...incoming,
        chat_history: incoming.chat_history !== undefined
            ? incoming.chat_history
            : (existing.chat_history || []),
        event_draft: incoming.event_draft !== undefined
            ? incoming.event_draft
            : (existing.event_draft || {}),
        active_workflow: incoming.active_workflow !== undefined
            ? incoming.active_workflow
            : (existing.active_workflow ?? null),
        session_lifecycle: incoming.session_lifecycle !== undefined
            ? incoming.session_lifecycle
            : (existing.session_lifecycle ?? null)
    };
}

/**
 * Applies explicitly provided top-level session columns.
 */
function applySessionFields(session, { client_number, client_type, first_name, last_name, email }) {
    if (client_number !== undefined) session.client_number = client_number;
    if (client_type !== undefined) session.client_type = client_type;
    if (first_name !== undefined) session.first_name = first_name;
    if (last_name !== undefined) session.last_name = last_name;
    if (email !== undefined) session.email = email;
}

/**
 * Logs structured DB/session diagnostics and maps transient DB outages to 503.
 */
function handleSessionError(res, context, error, errorMessage) {
    const errorCode = error?.original?.code || error?.parent?.code || error?.name || 'UNKNOWN_ERROR';
    console.error(`[CHAT-SESSION] ${context} failed [${errorCode}]:`, error?.message || error);

    const status = DB_UNAVAILABLE_ERRORS.has(error?.name) ? 503 : 500;
    return res.status(status).json({
        success: false,
        error: errorMessage,
        error_code: errorCode,
        details: process.env.NODE_ENV === 'production' ? 'Internal server error' : error?.message
    });
}

/**
 * SYNC CHAT SESSION (Memory Persistence)
 *
 * Updates the "Vault" (chatsessions row) with the latest Python agent state.
 */
exports.syncChatSession = async (req, res) => {
    const {
        threadId,
        client_number,
        client_type,
        first_name,
        last_name,
        email,
        metadata: incomingMetadata
    } = req.body || {};

    const tenantId = req.headers?.['x-tenant-id'] || req.body?.tenantId;

    console.log(`[SYNC] Updating Vault for Tenant: ${tenantId}, Thread: ${threadId}`);

    try {
        if (!tenantId) {
            return res.status(400).json({ error: "tenantId is required" });
        }

        if (!threadId) {
            return res.status(400).json({ error: "threadId is required" });
        }

        const topLevelFields = { client_number, client_type, first_name, last_name, email };
        let session = await ChatSession.findOne({ where: { tenantId, threadId } });

        if (!session) {
            const updatedMetadata = buildMergedMetadata({}, incomingMetadata);
            try {
                session = await ChatSession.create({
                    tenantId,
                    threadId,
                    client_number,
                    client_type,
                    first_name,
                    last_name,
                    email,
                    metadata: updatedMetadata
                });
            } catch (createError) {
                if (createError.name !== 'SequelizeUniqueConstraintError') {
                    throw createError;
                }
                session = await ChatSession.findOne({ where: { tenantId, threadId } });
                if (!session) throw createError;

                applySessionFields(session, topLevelFields);
                session.metadata = buildMergedMetadata(session.metadata, incomingMetadata);
                session.changed('metadata', true);
                await session.save();
            }
        } else {
            applySessionFields(session, topLevelFields);
            session.metadata = buildMergedMetadata(session.metadata, incomingMetadata);
            session.changed('metadata', true);
            await session.save();
        }

        return res.status(200).json(session);
    } catch (error) {
        return handleSessionError(res, 'syncChatSession', error, 'Failed to sync session state');
    }
};

/**
 * GET CHAT SESSION (Memory Rehydration)
 *
 * Fetches the latest "Vault" state for a tenant to prevent AI amnesia.
 */
exports.getChatSession = async (req, res) => {
    try {
        const { threadId } = req.query || {};
        const tenantId = req.headers?.['x-tenant-id'] || req.query?.tenantId;

        if (!tenantId) {
            return res.status(400).json({ error: "Missing tenantId parameter" });
        }
        if (!threadId) {
            return res.status(400).json({ error: "Missing threadId parameter" });
        }

        const session = await ChatSession.findOne({ where: { tenantId, threadId } });

        if (!session) {
            return res.status(200).json({
                tenantId,
                threadId,
                client_number: null,
                client_type: null,
                first_name: null,
                last_name: null,
                email: null,
                metadata: buildMergedMetadata({}, {})
            });
        }

        return res.status(200).json({
            id: session.id,
            tenantId: session.tenantId,
            threadId: session.threadId,
            client_number: session.client_number,
            client_type: session.client_type,
            first_name: session.first_name,
            last_name: session.last_name,
            email: session.email,
            metadata: buildMergedMetadata(session.metadata, {})
        });
    } catch (error) {
        return handleSessionError(res, 'getChatSession', error, 'Failed to retrieve vault state');
    }
};

/**
 * CLEAR CHAT SESSION
 * Hard-deletes the chatsession row for a tenant+thread combination.
 * Called by Python agent on workflow completion.
 */
exports.clearChatSession = async (req, res) => {
    const tenantId = req.headers?.['x-tenant-id'] || req.query?.tenantId || req.body?.tenantId;
    const threadId = req.query?.threadId || req.body?.threadId;

    try {
        if (!tenantId) {
            return res.status(400).json({ success: false, message: "tenantId is required" });
        }
        if (!threadId) {
            return res.status(400).json({ success: false, message: "threadId is required" });
        }

        const deletedCount = await ChatSession.destroy({ where: { tenantId, threadId } });

        if (deletedCount === 0) {
            return res.status(404).json({ success: false, message: "Session not found or already cleared." });
        }

        return res.status(200).json({ success: true, message: "Session cleared." });
    } catch (error) {
        return handleSessionError(res, 'clearChatSession', error, 'Failed to clear session');
    }
};

/**
 * GET PENDING SESSIONS
 * Returns all active (non-cleared) sessions for a tenant in a tabular format.
 */
exports.getPendingSessions = async (req, res) => {
    try {
        const tenantId = req.headers?.['x-tenant-id'] || req.query?.tenantId;

        if (!tenantId) {
            return res.status(400).json({ success: false, message: 'tenantId is required' });
        }

        const allSessions = await ChatSession.findAll({
            where: { tenantId },
            order: [['updatedAt', 'DESC']]
        });

        // Filter out sessions that are explicitly cleared or completed
        const pendingSessions = allSessions.filter(s => {
            const meta = normalizeMetadata(s.metadata);
            return meta.active_workflow !== 'cleared' && meta.session_lifecycle !== 'completed';
        });

        const tableData = pendingSessions.map(session => {
            const meta = normalizeMetadata(session.metadata);
            const workflowType = meta.active_workflow || 'unknown';
            let draftTitle = 'Unknown Draft';

            if (workflowType === 'calendar') {
                draftTitle = meta.event_draft?.title
                    ? `Meeting: ${meta.event_draft.title}`
                    : 'Unscheduled Meeting';
            } else if (workflowType === 'client') {
                const name = [session.first_name, session.last_name].filter(Boolean).join(' ');
                draftTitle = name ? `Client: ${name}` : 'Client: Details Pending';
            } else if (workflowType === 'contact') {
                const cd = meta.contact_draft || {};
                const name = [cd.first_name, cd.last_name].filter(Boolean).join(' ');
                draftTitle = name ? `Contact: ${name}` : 'Contact: Details Pending';
            }

            return {
                threadId: session.threadId,
                workflowType: workflowType.charAt(0).toUpperCase() + workflowType.slice(1),
                draftTitle,
                startedOn: session.createdAt,
                lastActivity: session.updatedAt
            };
        });

        return res.status(200).json({ success: true, drafts: tableData });
    } catch (error) {
        return handleSessionError(res, 'getPendingSessions', error, 'Server error');
    }
};
