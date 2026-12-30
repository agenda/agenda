import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import type { Agenda } from 'agenda';
import type { FastifyInstance, FastifyPluginCallback, FastifyRequest, FastifyReply } from 'fastify';
import { AgendashController } from '../AgendashController.js';
import { cspHeader } from '../csp.js';
import type { ApiQueryParams, CreateJobRequest, DeleteRequest, RequeueRequest, RetryRequest, PauseRequest, ResumeRequest, LogsQueryParams } from '../types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

interface ApiQuerystring {
	job?: string;
	state?: string;
	q?: string;
	property?: string;
	isObjectId?: string;
	skip?: string;
	limit?: string;
	sortBy?: string;
	sortDir?: string;
}

/**
 * Create Fastify plugin for Agendash
 *
 * @example
 * ```typescript
 * import Fastify from 'fastify';
 * import { Agenda } from 'agenda';
 * import { createFastifyPlugin } from 'agendash';
 *
 * const fastify = Fastify();
 * const agenda = new Agenda({ db: { address: 'mongodb://localhost/agenda' } });
 *
 * fastify.register(createFastifyPlugin(agenda), { prefix: '/dash' });
 * ```
 */
export function createFastifyPlugin(agenda: Agenda): FastifyPluginCallback {
	const controller = new AgendashController(agenda);

	return async (instance: FastifyInstance) => {
		// Register static file serving
		const fastifyStatic = await import('@fastify/static');
		await instance.register(fastifyStatic.default, {
			root: join(__dirname, '../../public')
		});

		// Index route with CSP header
		instance.get('/', async (_request: FastifyRequest, reply: FastifyReply) => {
			reply.header('Content-Security-Policy', cspHeader);
			return reply.sendFile('index.html');
		});

		// API routes
		instance.get<{ Querystring: ApiQuerystring }>(
			'/api',
			async (request: FastifyRequest<{ Querystring: ApiQuerystring }>, reply: FastifyReply) => {
				try {
					const { job, state, q, property, isObjectId, skip, limit, sortBy, sortDir } = request.query;
					const params: ApiQueryParams = {
						name: job,
						state,
						search: q,
						property,
						isObjectId,
						skip: skip ? parseInt(skip, 10) : 0,
						limit: limit ? parseInt(limit, 10) : 50,
						sortBy,
						sortDir
					};
					const result = await controller.getJobs(params);
					return reply.send(result);
				} catch (error) {
					return reply
						.status(400)
						.send({ error: error instanceof Error ? error.message : 'Unknown error' });
				}
			}
		);

		instance.post<{ Body: RequeueRequest }>(
			'/api/jobs/requeue',
			async (request: FastifyRequest<{ Body: RequeueRequest }>, reply: FastifyReply) => {
				try {
					const { jobIds } = request.body;
					const result = await controller.requeueJobs(jobIds);
					return reply.send(result);
				} catch (error) {
					return reply
						.status(404)
						.send({ error: error instanceof Error ? error.message : 'Unknown error' });
				}
			}
		);

		instance.post<{ Body: RetryRequest }>(
			'/api/jobs/retry',
			async (request: FastifyRequest<{ Body: RetryRequest }>, reply: FastifyReply) => {
				try {
					const { jobIds } = request.body;
					const result = await controller.retryJobs(jobIds);
					return reply.send(result);
				} catch (error) {
					return reply
						.status(404)
						.send({ error: error instanceof Error ? error.message : 'Unknown error' });
				}
			}
		);

		instance.post<{ Body: DeleteRequest }>(
			'/api/jobs/delete',
			async (request: FastifyRequest<{ Body: DeleteRequest }>, reply: FastifyReply) => {
				try {
					const { jobIds } = request.body;
					const result = await controller.deleteJobs(jobIds);
					return reply.send(result);
				} catch (error) {
					return reply
						.status(404)
						.send({ error: error instanceof Error ? error.message : 'Unknown error' });
				}
			}
		);

		instance.post<{ Body: CreateJobRequest }>(
			'/api/jobs/create',
			async (request: FastifyRequest<{ Body: CreateJobRequest }>, reply: FastifyReply) => {
				try {
					const result = await controller.createJob(request.body);
					return reply.send(result);
				} catch (error) {
					return reply
						.status(400)
						.send({ error: error instanceof Error ? error.message : 'Unknown error' });
				}
			}
		);

		instance.post<{ Body: PauseRequest }>(
			'/api/jobs/pause',
			async (request: FastifyRequest<{ Body: PauseRequest }>, reply: FastifyReply) => {
				try {
					const { jobIds } = request.body;
					const result = await controller.pauseJobs(jobIds);
					return reply.send(result);
				} catch (error) {
					return reply
						.status(400)
						.send({ error: error instanceof Error ? error.message : 'Unknown error' });
				}
			}
		);

		instance.post<{ Body: ResumeRequest }>(
			'/api/jobs/resume',
			async (request: FastifyRequest<{ Body: ResumeRequest }>, reply: FastifyReply) => {
				try {
					const { jobIds } = request.body;
					const result = await controller.resumeJobs(jobIds);
					return reply.send(result);
				} catch (error) {
					return reply
						.status(400)
						.send({ error: error instanceof Error ? error.message : 'Unknown error' });
				}
			}
		);

		instance.get<{ Querystring: { fullDetails?: string } }>(
			'/api/stats',
			async (request: FastifyRequest<{ Querystring: { fullDetails?: string } }>, reply: FastifyReply) => {
				try {
					const fullDetails = request.query.fullDetails === 'true';
					const result = await controller.getStats(fullDetails);
					return reply.send(result);
				} catch (error) {
					return reply
						.status(500)
						.send({ error: error instanceof Error ? error.message : 'Unknown error' });
				}
			}
		);

		// Logs endpoint
		instance.get<{ Querystring: Record<string, string | undefined> }>(
			'/api/logs',
			async (request: FastifyRequest<{ Querystring: Record<string, string | undefined> }>, reply: FastifyReply) => {
				try {
					const { query } = request;
					const params: LogsQueryParams = {
						jobId: query.jobId,
						jobName: query.jobName,
						level: query.level,
						event: query.event,
						from: query.from,
						to: query.to,
						limit: query.limit ? parseInt(query.limit, 10) : 50,
						offset: query.offset ? parseInt(query.offset, 10) : 0,
						sort: (query.sort as 'asc' | 'desc') || 'desc'
					};
					const result = await controller.getLogs(params);
					return reply.send(result);
				} catch (error) {
					return reply
						.status(500)
						.send({ error: error instanceof Error ? error.message : 'Unknown error' });
				}
			}
		);

		// SSE endpoint for real-time job state notifications
		instance.get('/api/events', async (request: FastifyRequest, reply: FastifyReply) => {
			// Check if state notifications are available
			if (!controller.hasStateNotifications()) {
				return reply
					.status(501)
					.send({ error: 'State notifications not available. Configure a notification channel that supports state subscriptions.' });
			}

			// Set up SSE headers
			reply.raw.setHeader('Content-Type', 'text/event-stream');
			reply.raw.setHeader('Cache-Control', 'no-cache');
			reply.raw.setHeader('Connection', 'keep-alive');
			reply.raw.setHeader('X-Accel-Buffering', 'no'); // Disable nginx buffering

			// Send initial connection message
			reply.raw.write('event: connected\ndata: {"connected":true}\n\n');

			// Subscribe to state notifications
			const unsubscribe = controller.createStateStream((notification) => {
				reply.raw.write(`data: ${JSON.stringify(notification)}\n\n`);
			});

			// Clean up on client disconnect
			request.raw.on('close', () => {
				unsubscribe();
			});

			// Don't return anything - keep connection open
			return reply;
		});
	};
}
