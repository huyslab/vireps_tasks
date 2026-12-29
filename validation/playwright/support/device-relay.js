import { expect } from '@playwright/test';
import { webcrypto } from 'node:crypto';

/**
 * The relay as an enrolled tablet meets it, for tests that sign their requests for real:
 * it enrols devices, answers their status checks, and lets a write through only if its
 * signature holds. The checks are those of infrastructure/redcap-relay/device_auth.py.
 */

export const REDCAP_ENDPOINT = 'https://7vv2kgkas9.execute-api.eu-north-1.amazonaws.com/Prod/redcap';
const ENROLLMENT_CODE = '7K3M-P9XR-D2HF';
const MAX_AGE_SECONDS = 300;

const fromBase64url = (value) => Buffer.from(value, 'base64url');

/**
 * Adds the relay's device routes to `relay` (prepare(), resumption.js), whose `connection`
 * they follow: 'down' refuses requests and 'stalled' never answers them. The relay then has
 * `statusChecks`, one entry per status request with the connection it met; `refused`, why
 * each refused request was; and `refuses(request)`, which the write route asks.
 */
export async function addDeviceRoutes(context, relay) {
    const devices = new Map();
    const nonces = new Set();
    Object.assign(relay, { statusChecks: [], refused: [] });

    /** Why the relay would refuse this request, or null. A write's nonce is spent by it. */
    async function problemWith(request, { recordId, spendNonce }) {
        const headers = request.headers();
        const deviceId = headers['x-device-id'];
        const timestamp = headers['x-request-timestamp'];
        const nonce = headers['x-request-nonce'];
        const publicKey = devices.get(deviceId);
        if (!publicKey) return 'unknown device';
        if (headers['x-record-id'] !== recordId) return 'signed for another record';
        const key = await webcrypto.subtle.importKey('jwk', publicKey, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
        const signed = await webcrypto.subtle.verify(
            { name: 'ECDSA', hash: 'SHA-256' },
            key,
            fromBase64url(headers['x-device-signature'] ?? ''),
            new TextEncoder().encode(['v1', deviceId, recordId, timestamp, nonce].join('\n'))
        );
        if (!signed) return 'bad signature';
        if (Math.abs(Date.now() / 1000 - Number(timestamp)) > MAX_AGE_SECONDS) return 'stale timestamp';
        if (spendNonce) {
            if (nonces.has(nonce)) return 'replayed nonce';
            nonces.add(nonce);
        }
        return null;
    }

    relay.refuses = async (request) => {
        const problem = await problemWith(request, { recordId: request.postDataJSON()[0].record_id, spendNonce: true });
        if (problem) relay.refused.push(problem);
        return problem !== null;
    };

    const reply = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    await context.route(`${REDCAP_ENDPOINT}/enroll`, async (route) => {
        const { enrollment_code, device_id, public_key } = route.request().postDataJSON();
        if (enrollment_code !== ENROLLMENT_CODE.replaceAll('-', '')) {
            await reply(route, 401, { error: 'Enrollment code is invalid or expired' });
            return;
        }
        devices.set(device_id, public_key);
        await reply(route, 201, { device_id, label: 'Test tablet', status: 'approved' });
    });

    await context.route(`${REDCAP_ENDPOINT}/device-status`, async (route) => {
        relay.statusChecks.push(relay.connection);
        if (relay.connection === 'stalled') return;
        if (relay.connection === 'down') {
            await route.abort('internetdisconnected');
            return;
        }
        const server_time = Math.floor(Date.now() / 1000);
        const problem = await problemWith(route.request(), { recordId: '__device_status__', spendNonce: false });
        if (problem) {
            relay.refused.push(problem);
            await reply(route, 401, { error: 'Unauthorized', server_time });
            return;
        }
        await reply(route, 200, { status: 'approved', server_time });
    });
}

/** Enrols the tablet on the enrolment page, as the study team does, and closes the page. */
export async function enrolTablet(context, origin) {
    const page = await context.newPage();
    await page.goto(`${origin}/device-enrollment.html`);
    await page.locator('#enrollment-code').fill(ENROLLMENT_CODE);
    await page.getByRole('button', { name: 'Approve device' }).click();
    await expect(page.locator('#status')).toContainText('Test tablet is approved');
    await page.close();
}
