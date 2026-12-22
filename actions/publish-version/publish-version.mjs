import { randomUUID } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const GITHUB_API_URL = 'https://api.github.com';
const REQUEST_TIMEOUT_MS = 30_000;
const RETRYABLE_PROGRESS_STATUSES = new Set([429, 500, 502, 503, 504]);

export class HttpError extends Error {
    constructor(message, status) {
        super(message);
        this.name = 'HttpError';
        this.status = status;
    }
}

function input(name, required = false) {
    const value = (process.env[`INPUT_${name.replaceAll('-', '_').toUpperCase()}`] || '').trim();
    if (required && !value) throw new Error(`Input ${name} is required.`);
    return value;
}

function parseBoolean(value, name) {
    if (value === 'true') return true;
    if (value === 'false') return false;
    throw new Error(`Input ${name} must be true or false.`);
}

function parsePositiveInteger(value, name) {
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) throw new Error(`Input ${name} must be a positive integer.`);
    return Number(value);
}

function isLoopback(hostname) {
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

export function normalizeServiceUrl(value, name) {
    let url;
    try {
        url = new URL(value);
    } catch {
        throw new Error(`${name} must be an absolute URL.`);
    }
    if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
        throw new Error(`${name} must be an origin without credentials, a path, a query, or a fragment.`);
    }
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
        throw new Error(`${name} must use HTTPS, except for a loopback development URL.`);
    }
    return url.origin;
}

function safeMessage(value) {
    return String(value).replace(/[\r\n]+/g, ' ').trim();
}

function commandValue(value) {
    return safeMessage(value).replaceAll('%', '%25').replaceAll(':', '%3A').replaceAll(',', '%2C');
}

function annotate(level, message) {
    process.stdout.write(`::${level}::${commandValue(message)}\n`);
}

function log(message) {
    process.stdout.write(`Vertesia: ${safeMessage(message)}\n`);
}

function mask(value) {
    if (value) process.stdout.write(`::add-mask::${commandValue(value)}\n`);
}

/** Request a build through GitHub. No GitHub credential is ever sent to Vertesia. */
export async function publishVersion(config, dependencies = {}) {
    const fetchImpl = dependencies.fetch ?? globalThis.fetch;
    const sleep = dependencies.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const now = dependencies.now ?? (() => Date.now());
    const onProgress = dependencies.onProgress ?? (() => {});
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(config.repository)) {
        throw new Error('repository must be a GitHub owner/name.');
    }
    if (config.alias !== undefined && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(config.alias)) {
        throw new Error('alias must contain 1-63 lowercase letters, numbers, or inner hyphens.');
    }
    if (config.promote !== undefined && typeof config.promote !== 'boolean') {
        throw new Error('promote must be true or false.');
    }
    const repositoryUrl = `${GITHUB_API_URL}/repos/${config.repository}`;
    const request = async (url, init = {}) => {
        const response = await fetchImpl(url, {
            ...init,
            redirect: 'error',
            headers: {
                Accept: 'application/vnd.github+json',
                Authorization: `Bearer ${config.credential}`,
                'X-GitHub-Api-Version': '2022-11-28',
                'Content-Type': 'application/json',
            },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!response.ok) throw new HttpError(`GitHub request failed with HTTP ${response.status}`, response.status);
        return response.json();
    };
    const deployment = await request(`${repositoryUrl}/deployments`, {
        method: 'POST',
        body: JSON.stringify({
            ref: config.commitSha,
            task: 'vertesia:publish-version',
            auto_merge: false,
            required_contexts: [],
            environment: `vertesia-${config.appId}`,
            transient_environment: true,
            production_environment: false,
            description: 'Build an immutable Vertesia app version',
            payload: { vertesia: {
                app_id: config.appId,
                server_url: config.serverUrl,
                ...(config.alias ? { alias: config.alias } : {}),
                ...(config.promote ? { promote: true } : {}),
            } },
        }),
    });
    if (!Number.isSafeInteger(deployment.id) || deployment.id <= 0 || deployment.sha !== config.commitSha) {
        throw new Error('GitHub returned an invalid deployment or a different commit.');
    }
    const started = { deployment_id: deployment.id, app_id: config.appId, source_commit: deployment.sha, status: 'queued' };
    if (!config.waitForCompletion) return started;
    const deadline = now() + config.timeoutSeconds * 1_000;
    let previousLabel = '';
    while (now() < deadline) {
        let statuses;
        try {
            statuses = await request(`${repositoryUrl}/deployments/${deployment.id}/statuses?per_page=1`);
        } catch (error) {
            if (!(error instanceof HttpError) || !RETRYABLE_PROGRESS_STATUSES.has(error.status)) throw error;
            await sleep(config.pollIntervalSeconds * 1_000);
            continue;
        }
        if (!Array.isArray(statuses)) throw new Error('GitHub returned invalid deployment statuses.');
        const latest = statuses[0];
        const state = latest?.state ?? 'queued';
        if (state !== previousLabel) {
            onProgress({ status: state, step: latest?.description ?? 'Waiting for the Vertesia webhook' });
            previousLabel = state;
        }
        if (state === 'success') {
            const version = /^Vertesia version: (\S+)$/.exec(latest.description ?? '')?.[1];
            return { ...started, status: 'completed', version_id: version, app_url: latest.environment_url };
        }
        if (state === 'failure' || state === 'error' || state === 'inactive') {
            throw new Error(`Version build or deployment failed: ${safeMessage(latest.description || state)}`);
        }
        await sleep(config.pollIntervalSeconds * 1_000);
    }
    throw new Error(`Version build did not finish within ${config.timeoutSeconds} seconds. Check the GitHub App webhook delivery and the app build in Vertesia.`);
}

async function setOutput(name, value) {
    if (value === undefined || value === null || value === '') return;
    const outputPath = process.env.GITHUB_OUTPUT;
    if (!outputPath) throw new Error('GITHUB_OUTPUT is not available. This script must run as a GitHub Action step.');
    const delimiter = `vertesia_${randomUUID()}`;
    await appendFile(outputPath, `${name}<<${delimiter}\n${String(value)}\n${delimiter}\n`);
}

async function writeSummary(result) {
    if (!process.env.GITHUB_STEP_SUMMARY) return;
    const rows = [
        ['App', result.app_id],
        ['Status', result.status],
        ['Version', result.version_id],
        ['Source commit', result.source_commit],
        ['App URL', result.app_url],
    ].filter(([, value]) => value);
    const markdown = ['### Vertesia app version', '', '| Field | Value |', '| --- | --- |'];
    for (const [label, value] of rows) markdown.push(`| ${label} | ${safeMessage(value).replaceAll('|', '\\|')} |`);
    markdown.push('');
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `${markdown.join('\n')}\n`);
}

export async function runAction() {
    const credential = input('github-token', true);
    const appId = input('app-id', true);
    const commitSha = input('commit-sha') || (process.env.GITHUB_SHA || '').trim();
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(commitSha)) {
        throw new Error('commit-sha must be an exact 40- or 64-character hexadecimal Git commit.');
    }

    const serverUrl = normalizeServiceUrl(input('server-url', true), 'server-url');
    const repository = (process.env.GITHUB_REPOSITORY || '').trim();
    const alias = input('alias') || undefined;
    const promote = parseBoolean(input('promote') || 'false', 'promote');
    const waitForCompletion = parseBoolean(input('wait-for-completion', true), 'wait-for-completion');
    const timeoutSeconds = parsePositiveInteger(input('timeout-seconds', true), 'timeout-seconds');
    const pollIntervalSeconds = parsePositiveInteger(
        input('poll-interval-seconds', true),
        'poll-interval-seconds',
    );

    mask(credential);
    log(`starting version build for ${appId} at ${commitSha}`);
    const result = await publishVersion(
        {
            credential,
            appId,
            commitSha,
            serverUrl,
            repository,
            alias,
            promote,
            waitForCompletion,
            timeoutSeconds,
            pollIntervalSeconds,
        },
        {
            onProgress: (progress) => log(`${progress.status}: ${progress.step}`),
        },
    );

    await Promise.all([
        setOutput('deployment-id', result.deployment_id),
        setOutput('status', result.status),
        setOutput('version-id', result.version_id),
        setOutput('source-commit', result.source_commit),
        setOutput('app-url', result.app_url),
    ]);
    await writeSummary(result);
    if (result.status === 'completed') annotate('notice', `Published Vertesia app version ${result.version_id}.`);
    else annotate('notice', `Requested Vertesia app version build through GitHub deployment ${result.deployment_id}.`);
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
    runAction().catch((error) => {
        annotate('error', error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    });
}
