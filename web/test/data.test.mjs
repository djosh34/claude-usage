import assert from 'node:assert/strict';
import { test } from 'node:test';
import { load } from '../src/lib/data.ts';

const identity = { account: 'a', email: 'a@example.com' };
const codex = { ...identity, account: 'codex:a' };
const now = Math.floor(Date.now() / 300000) * 300;
const history = {
	accounts: [identity, { account: 'b', email: 'b@example.com' }, codex],
	samples: [[now, 0, '5h', 45], [now, 1, '5h', 23], [now, 2, '5h', 75]]
};

function mockAPI(t, quota, stored = history) {
	t.mock.method(globalThis, 'fetch', async (path, { signal }) => {
		assert.ok(signal instanceof AbortSignal);
		if (path === '/api/usage/codex') return quota();
		if (path === '/api/history') return Response.json(stored);
		assert.equal(path, '/api/usage');
		return Response.json([{ ...identity, window: '5h', utilization: 46, resets_at: null }]);
	});
}

test('Claude and history render before a stalled Codex read finishes', async (t) => {
	const pending = Promise.withResolvers();
	mockAPI(t, () => pending.promise);
	const result = await load(new AbortController().signal);
	const { accounts, series } = result.data;
	assert.equal(accounts[0].label, 'Claude a@example.com');
	assert.deepEqual(accounts[0].live.h5, { pct: 46, at: null });
	assert.deepEqual(series.map((s) => s.h5[0]), [45, 23, 75]);
	assert.equal(new Set(series.map((s) => s.color)).size, 3);
	assert.equal(series[2].codex, true);
	assert.equal(series[2].label, 'Codex a@example.com');
	const reset = '2027-01-15T08:00:00Z';
	pending.resolve(Response.json([{ ...codex, window: 'weekly', utilization: 0, resets_at: reset }]));
	const [, card] = (await result.withCodex).accounts;
	assert.equal(card.color, series[2].color);
	assert.equal(card.label, series[2].label);
	assert.equal(card.live.h5, null);
	assert.deepEqual(card.live.wk, { pct: 0, at: Date.parse(reset) });
});

test('each refresh reads Codex again, including after an error or missing identity', async (t) => {
	const responses = [new Response(null, { status: 502 }), Response.json([{ account: 'codex:', email: '', error: 'no identity' }]), Response.json([])];
	mockAPI(t, () => responses.shift());
	for (const error of ['Could not load Codex quota', 'no identity', null]) {
		const result = await load(new AbortController().signal);
		const cards = (await result.withCodex).accounts.filter((a) => a.codex);
		assert.equal(result.data.series[2].h5[0], 75);
		assert.equal(result.data.accounts[0].live.h5.pct, 46);
		if (error) {
			assert.equal(cards[0].label, 'Codex');
			assert.equal(cards[0].error, error);
			assert.equal(cards[0].live.h5, null);
		} else assert.deepEqual(cards, []);
	}
});

test('current emails replace stale and blank labels without changing series or colours', async (t) => {
	const current = { ...codex, email: 'current@example.com' };
	mockAPI(t, () => Response.json([{ ...current, window: '5h', utilization: 76, resets_at: null }]), {
		...history,
		accounts: [{ ...identity, email: 'old@example.com' }, history.accounts[1], { ...codex, email: '' }]
	});
	const result = await load(new AbortController().signal);
	assert.equal(result.data.accounts[0].label, 'Claude a@example.com');
	assert.equal(result.data.series[0].label, 'Claude a@example.com');
	const complete = await result.withCodex;
	assert.equal(complete.accounts[1].label, 'Codex current@example.com');
	assert.equal(complete.series[2].label, 'Codex current@example.com');
	assert.equal(complete.series[2].color, result.data.series[2].color);
	assert.equal(complete.series[2].h5, result.data.series[2].h5);
});
