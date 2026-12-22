import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeServiceUrl, publishVersion } from './publish-version.mjs';

const SHA = 'a'.repeat(40);
const json = (body, status = 200) => Response.json(body, { status });
const config = (overrides = {}) => ({
    credential: 'github-workflow-token', repository: 'example/app', appId: 'my-app', commitSha: SHA,
    serverUrl: 'https://api.example.test', waitForCompletion: true, timeoutSeconds: 60, pollIntervalSeconds: 1,
    ...overrides,
});

test('creates a GitHub deployment and reads completion without sending credentials to Vertesia', async () => {
    const calls = [];
    const responses = [json({ id: 42, sha: SHA }), json([{ state: 'in_progress' }]),
        json([{ state: 'success', description: 'Vertesia version: version-42', environment_url: 'https://app.example.test' }])];
    const result = await publishVersion(config(), { fetch: async (url, init) => {
        calls.push({ url, init }); return responses.shift();
    }, sleep: async () => {} });
    assert.equal(result.version_id, 'version-42');
    assert.equal(result.status, 'completed');
    assert.equal(result.deployment_id, 42);
    assert.ok(calls.every(({ url, init }) => url.startsWith('https://api.github.com/repos/example/app/') &&
        init.headers.Authorization === 'Bearer github-workflow-token' && init.redirect === 'error'));
    assert.deepEqual(JSON.parse(calls[0].init.body), {
        ref: SHA, task: 'vertesia:publish-version', auto_merge: false, required_contexts: [],
        environment: 'vertesia-my-app', transient_environment: true, production_environment: false,
        description: 'Build an immutable Vertesia app version',
        payload: { vertesia: { app_id: 'my-app', server_url: 'https://api.example.test' } },
    });
});

test('can request a build without waiting', async () => {
    let count = 0;
    const result = await publishVersion(config({ waitForCompletion: false }), {
        fetch: async () => { count++; return json({ id: 42, sha: SHA }); },
    });
    assert.equal(count, 1);
    assert.equal(result.status, 'queued');
});

test('rejects a deployment for another commit', async () => {
    await assert.rejects(publishVersion(config(), { fetch: async () => json({ id: 42, sha: 'b'.repeat(40) }) }), /different commit/);
});

test('rejects non-GitHub repository paths before a request', async () => {
    await assert.rejects(publishVersion(config({ repository: '../secret?token=leak' })), /owner\/name/);
});

test('reports build failure without treating request acceptance as success', async () => {
    const responses = [json({ id: 42, sha: SHA }), json([{ state: 'failure', description: 'Build failed' }])];
    await assert.rejects(publishVersion(config(), { fetch: async () => responses.shift() }), /Build failed/);
});

test('does not retry a deployment creation with an ambiguous error', async () => {
    let count = 0;
    await assert.rejects(publishVersion(config(), { fetch: async () => { count++; return json({}, 503); } }), /503/);
    assert.equal(count, 1);
});

test('retries transient polling failures', async () => {
    const responses = [json({ id: 42, sha: SHA }), json({}, 503), json([{ state: 'success' }])];
    const result = await publishVersion(config(), { fetch: async () => responses.shift(), sleep: async () => {} });
    assert.equal(result.status, 'completed');
});

test('times out when no webhook status arrives', async () => {
    let now = 0;
    let count = 0;
    await assert.rejects(publishVersion(config({ timeoutSeconds: 2 }), {
        fetch: async () => count++ === 0 ? json({ id: 42, sha: SHA }) : json([]),
        now: () => now, sleep: async (ms) => { now += ms; },
    }), /webhook delivery/);
});

test('validates service origins', () => {
    assert.equal(normalizeServiceUrl('https://api.example.test/', 'server-url'), 'https://api.example.test');
    assert.throws(() => normalizeServiceUrl('https://secret@api.example.test', 'server-url'), /credentials/);
    assert.throws(() => normalizeServiceUrl('http://api.example.test', 'server-url'), /HTTPS/);
});

for (const options of [{ alias: 'staging' }, { promote: true }, { alias: 'prod', promote: true }]) {
    test(`includes requested deployment options in GitHub's signed payload: ${JSON.stringify(options)}`, async () => {
        let body;
        await publishVersion(config({ ...options, waitForCompletion: false }), {
            fetch: async (_url, init) => { body = JSON.parse(init.body); return json({ id: 42, sha: SHA }); },
        });
        assert.deepEqual(body.payload.vertesia, {
            app_id: 'my-app', server_url: 'https://api.example.test', ...options,
        });
    });
}

test('validates deployment options before creating a GitHub deployment', async () => {
    for (const alias of ['', 'Production', '-prod', 'prod-', 'prod/staging', 'a'.repeat(64)]) {
        await assert.rejects(publishVersion(config({ alias })), /alias must/);
    }
    await assert.rejects(publishVersion(config({ promote: 'false' })), /promote must/);
});
