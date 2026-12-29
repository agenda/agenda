import { describe, it, expect, afterEach, vi } from 'vitest';
import request from 'supertest';
import type { Agenda } from 'agenda';
import { createServer } from '../src/server.js';

describe('webhook jobs', () => {
	afterEach(() => vi.unstubAllGlobals());

	it.each(['GET', 'head'])('runs a %s webhook for a job that has data', async method => {
		const definitions: Record<string, (job: unknown) => Promise<void>> = {};
		const agenda = {
			definitions,
			define: (name: string, fn: (job: unknown) => Promise<void>) => (definitions[name] = fn)
		} as unknown as Agenda;
		await request(createServer({ agenda }).callback())
			.post('/api/job')
			.send({ name: 'ping', url: 'http://example.invalid/', method })
			.expect(200);

		const sent: Request[] = [];
		vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
			sent.push(new Request(url, init)); // validates the request like fetch() does
			return new Response();
		});

		await definitions.ping({ attrs: { data: { a: 1 } } });

		expect(sent).toHaveLength(1);
	});
});
