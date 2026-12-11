const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');
const { SecretsManagerClient, GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager');

// Resolve Base Directory to the project root
const BASE_DIR = path.resolve(__dirname, '..', '..');

const RDS_ALIASES = {
    host: 'DB_HOST',
    port: 'DB_PORT',
    dbname: 'DB_NAME'
};

/**
 * Parses a JSON SecretString into trimmed [envKey, value] entries,
 * expanding RDS aliases (username, password, host, port, dbname).
 */
function extractSecretEntries(secretString, { isRdsTarget = false } = {}) {
    let parsed;
    try {
        parsed = JSON.parse(secretString);
    } catch (parseErr) {
        throw new Error(`Invalid JSON payload: ${parseErr.message}`);
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Expected SecretString to be a JSON object.');
    }

    const entries = [];
    for (const [rawKey, rawVal] of Object.entries(parsed)) {
        if (rawVal === null || rawVal === undefined) continue;
        const cleanVal = String(rawVal).trim();
        entries.push([rawKey, cleanVal]);

        if (rawKey === 'username') {
            entries.push(['DB_USER', cleanVal]);
        } else if (rawKey === 'password') {
            entries.push(['DB_PASSWORD', cleanVal]);
        } else if (isRdsTarget && RDS_ALIASES[rawKey] && cleanVal && !(RDS_ALIASES[rawKey] in parsed)) {
            entries.push([RDS_ALIASES[rawKey], cleanVal]);
        }
    }

    return entries;
}

async function loadAwsSecrets(baseDir = BASE_DIR) {
    // Safely load local .env variables
    try {
        const envPath = path.join(baseDir, '.env');
        if (fs.existsSync(envPath)) {
            dotenv.config({ path: envPath });
        }
    } catch (e) {
        // Pass silently if dotenv fails
    }

    const defaultRegion = (process.env.AWS_REGION || '').trim() || 'us-east-1';
    const rdsEuRegion = (process.env.AWS_RDS_EU_REGION || '').trim() || 'eu-north-1';

    const secretTargets = [
        { id: process.env.AWS_SECRET_ID, region: defaultRegion, kind: 'app' },
        { id: process.env.AWS_RDS_SECRET_ID, region: rdsEuRegion, kind: 'rds' }
    ];

    // Process each targeted secret sequentially
    for (const target of secretTargets) {
        const secretId = target.id ? String(target.id).trim() : '';
        const targetRegion = target.region;
        const isRdsTarget = target.kind === 'rds';

        if (!secretId) continue;

        try {
            const client = new SecretsManagerClient({ region: targetRegion, maxAttempts: 2 });
            const command = new GetSecretValueCommand({ SecretId: secretId });
            const response = await client.send(command, {
                abortSignal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(5000) : undefined
            });

            if (!response.SecretString) {
                throw new Error(`Secret '${secretId}' did not contain a SecretString payload.`);
            }

            const entries = extractSecretEntries(response.SecretString, { isRdsTarget });

            // Inject secrets into process.env
            for (const [key, cleanVal] of entries) {
                if (process.env[key] !== undefined && process.env[key] !== cleanVal) {
                    console.warn(`[AWS SECRETS] Warning: Overwriting existing environment variable '${key}' with value from secret '${secretId}'`);
                }
                console.log(`[AWS SECRETS] Loading key '${key}' from '${secretId}' out of [${targetRegion}]`);
                process.env[key] = cleanVal;
            }
            console.log(`[AWS SECRETS] Successfully loaded ${entries.length} key(s) from '${secretId}' out of [${targetRegion}]`);
        } catch (error) {
            console.error(`[AWS SECRETS] Critical - Failed to load '${secretId}' from [${targetRegion}]: ${error.message}`);
            throw error;
        }
    }

    // --- Validation Step ---
    // Ensure all critical required variables are present after secrets loading
    const REQUIRED_SECRETS = [
        'CORE_API_KEY',
        'REDIS_PASS',
        'GOOGLE_CLIENT_ID',
        'GOOGLE_CLIENT_SECRET',
        'MICROSOFT_CLIENT_ID',
        'MICROSOFT_CLIENT_SECRET',
        'OPENAI_API_KEY',
        'PINECONE_API_KEY',
        'SENTRY_DSN',
        'BASE_URL',
        'RABBITMQ_URL',
        'SERVICE_USER_NAME',
        'SERVICE_USER_PASS'
    ];

    const missingSecrets = REQUIRED_SECRETS.filter(key => !process.env[key]);

    if (missingSecrets.length > 0) {
        const errorMsg = `[AWS SECRETS] Critical - Missing required secrets: ${missingSecrets.join(', ')}`;
        console.error(errorMsg);
        throw new Error(errorMsg);
    }
}

// Export for execution at the app's entry point
module.exports = { loadAwsSecrets, extractSecretEntries, BASE_DIR };
