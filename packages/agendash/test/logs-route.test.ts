import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Koa from 'koa';
import Fastify from 'fastify';
import Hapi from '@hapi/hapi';
import Inert from '@hapi/inert';
import request from 'supertest';
import { Agenda } from 'agenda';
import { MongoBackend } from '@agendajs/mongo-backend';
import { createKoaMiddlewareAsync } from '../src/middlewares/koa.js';
import { createFastifyPlugin } from '../src/middlewares/fastify.js';
import { createHapiPlugin } from '../src/middlewares/hapi.js';
import { mockMongo, IMockMongo } from './helpers/mock-mongodb.js';

describe('GET /api/logs', () => {
	const path = '/api/logs?jobName=test-job&level=error&limit=10';
	let mongo: IMockMongo;
	let agenda: Agenda;

	beforeEach(async () => {
		mongo = await mockMongo();
		agenda = new Agenda({ backend: new MongoBackend({ mongo: mongo.db }), logging: true });
		await agenda.ready;

		const entry = { timestamp: new Date(), jobName: 'test-job' };
		await agenda.jobLogger!.log({ ...entry, level: 'info', event: 'start', message: 'job started' });
		await agenda.jobLogger!.log({ ...entry, level: 'error', event: 'fail', message: 'job failed' });
	});

	afterEach(async () => {
		await agenda.stop();
		await mongo.disconnect();
	});

	const expectFailEntry = (statusCode: number, body: unknown) => {
		expect(statusCode).toBe(200);
		expect(body).toMatchObject({
			entries: [{ jobName: 'test-job', event: 'fail', message: 'job failed' }],
			total: 1,
			loggingEnabled: true
		});
	};

	it('returns the job logs with Koa', async () => {
		const app = new Koa();
		for (const middleware of await createKoaMiddlewareAsync(agenda)) {
			app.use(middleware);
		}

		const res = await request(app.callback()).get(path);

		expectFailEntry(res.status, res.body);
	});

	it('returns the job logs with Fastify', async () => {
		const app = Fastify();
		await app.register(createFastifyPlugin(agenda));

		const res = await app.inject(path);
		await app.close();

		expectFailEntry(res.statusCode, res.json());
	});

	it('returns the job logs with Hapi', async () => {
		const server = Hapi.server();
		await server.register(Inert);
		await server.register({ plugin: createHapiPlugin(agenda), options: {} });

		const res = await server.inject(path);

		expectFailEntry(res.statusCode, res.result);
	});
});
