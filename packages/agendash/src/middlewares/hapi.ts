import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import type { Agenda } from 'agenda';
import type { Server, Plugin, Request, ResponseToolkit } from '@hapi/hapi';
import { AgendashController } from '../AgendashController.js';
import { cspHeader } from '../csp.js';
import type { ApiQueryParams, CreateJobRequest, DeleteRequest, RequeueRequest, RetryRequest, PauseRequest, ResumeRequest, LogsQueryParams } from '../types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

interface AgendashHapiOptions {
	auth?: string | false;
}

interface ApiQuery {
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
 * Create Hapi plugin for Agendash
 *
 * @example
 * ```typescript
 * import Hapi from '@hapi/hapi';
 * import Inert from '@hapi/inert';
 * import { Agenda } from 'agenda';
 * import { createHapiPlugin } from 'agendash';
 *
 * const server = Hapi.server({ port: 3000 });
 * const agenda = new Agenda({ db: { address: 'mongodb://localhost/agenda' } });
 *
 * await server.register(Inert);
 * await server.register({
 *   plugin: createHapiPlugin(agenda),
 *   options: { auth: false },
 *   routes: { prefix: '/dash' }
 * });
 * ```
 */
export function createHapiPlugin(agenda: Agenda): Plugin<AgendashHapiOptions> {
	const controller = new AgendashController(agenda);

	return {
		name: 'agendash',
		version: '6.0.0',
		register: async (server: Server, options: AgendashHapiOptions) => {
			const authConfig = options.auth ?? false;

			// CSP header on all responses
			server.ext('onPreResponse', (request, h) => {
				const response = request.response;
				if ('header' in response && typeof response.header === 'function') {
					response.header('Content-Security-Policy', cspHeader);
				}
				return h.continue;
			});

			// Static files
			server.route({
				method: 'GET',
				path: '/{param*}',
				handler: {
					directory: {
						path: join(__dirname, '../../public')
					}
				},
				options: {
					auth: authConfig
				}
			});

			// API routes
			server.route({
				method: 'GET',
				path: '/api',
				handler: async (request: Request, h: ResponseToolkit) => {
					try {
						const query = request.query as ApiQuery;
						const params: ApiQueryParams = {
							name: query.job,
							state: query.state,
							search: query.q,
							property: query.property,
							isObjectId: query.isObjectId,
							skip: query.skip ? parseInt(query.skip, 10) : 0,
							limit: query.limit ? parseInt(query.limit, 10) : 50,
							sortBy: query.sortBy,
							sortDir: query.sortDir
						};
						return await controller.getJobs(params);
					} catch (error) {
						return h
							.response({ error: error instanceof Error ? error.message : 'Unknown error' })
							.code(400);
					}
				},
				options: {
					auth: authConfig
				}
			});

			server.route({
				method: 'POST',
				path: '/api/jobs/requeue',
				handler: async (request: Request, h: ResponseToolkit) => {
					try {
						const { jobIds } = request.payload as RequeueRequest;
						return await controller.requeueJobs(jobIds);
					} catch (error) {
						return h
							.response({ error: error instanceof Error ? error.message : 'Unknown error' })
							.code(404);
					}
				},
				options: {
					auth: authConfig
				}
			});

			server.route({
				method: 'POST',
				path: '/api/jobs/retry',
				handler: async (request: Request, h: ResponseToolkit) => {
					try {
						const { jobIds } = request.payload as RetryRequest;
						return await controller.retryJobs(jobIds);
					} catch (error) {
						return h
							.response({ error: error instanceof Error ? error.message : 'Unknown error' })
							.code(404);
					}
				},
				options: {
					auth: authConfig
				}
			});

			server.route({
				method: 'POST',
				path: '/api/jobs/delete',
				handler: async (request: Request, h: ResponseToolkit) => {
					try {
						const { jobIds } = request.payload as DeleteRequest;
						const result = await controller.deleteJobs(jobIds);
						if (result.deleted) {
							return h.response(result);
						}
						return h.response({ message: 'Jobs not deleted' }).code(404);
					} catch (error) {
						return h
							.response({ error: error instanceof Error ? error.message : 'Unknown error' })
							.code(404);
					}
				},
				options: {
					auth: authConfig
				}
			});

			server.route({
				method: 'POST',
				path: '/api/jobs/create',
				handler: async (request: Request, h: ResponseToolkit) => {
					try {
						const options = request.payload as CreateJobRequest;
						return await controller.createJob(options);
					} catch (error) {
						return h
							.response({ error: error instanceof Error ? error.message : 'Unknown error' })
							.code(400);
					}
				},
				options: {
					auth: authConfig
				}
			});

			server.route({
				method: 'POST',
				path: '/api/jobs/pause',
				handler: async (request: Request, h: ResponseToolkit) => {
					try {
						const { jobIds } = request.payload as PauseRequest;
						return await controller.pauseJobs(jobIds);
					} catch (error) {
						return h
							.response({ error: error instanceof Error ? error.message : 'Unknown error' })
							.code(400);
					}
				},
				options: {
					auth: authConfig
				}
			});

			server.route({
				method: 'POST',
				path: '/api/jobs/resume',
				handler: async (request: Request, h: ResponseToolkit) => {
					try {
						const { jobIds } = request.payload as ResumeRequest;
						return await controller.resumeJobs(jobIds);
					} catch (error) {
						return h
							.response({ error: error instanceof Error ? error.message : 'Unknown error' })
							.code(400);
					}
				},
				options: {
					auth: authConfig
				}
			});

			server.route({
				method: 'GET',
				path: '/api/stats',
				handler: async (request: Request, h: ResponseToolkit) => {
					try {
						const fullDetails = (request.query as { fullDetails?: string }).fullDetails === 'true';
						return await controller.getStats(fullDetails);
					} catch (error) {
						return h
							.response({ error: error instanceof Error ? error.message : 'Unknown error' })
							.code(500);
					}
				},
				options: {
					auth: authConfig
				}
			});

			// Logs endpoint
			server.route({
				method: 'GET',
				path: '/api/logs',
				handler: async (request: Request, h: ResponseToolkit) => {
					try {
						const query = request.query as Record<string, string | undefined>;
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
						return await controller.getLogs(params);
					} catch (error) {
						return h
							.response({ error: error instanceof Error ? error.message : 'Unknown error' })
							.code(500);
					}
				},
				options: {
					auth: authConfig
				}
			});

			// SSE endpoint for real-time job state notifications
			server.route({
				method: 'GET',
				path: '/api/events',
				handler: (request: Request, h: ResponseToolkit) => {
					// Check if state notifications are available
					if (!controller.hasStateNotifications()) {
						return h
							.response({ error: 'State notifications not available. Configure a notification channel that supports state subscriptions.' })
							.code(501);
					}

					// Create a PassThrough stream for SSE
					const { PassThrough } = require('stream');
					const stream = new PassThrough();

					// Send initial connection message
					stream.write('event: connected\ndata: {"connected":true}\n\n');

					// Subscribe to state notifications
					const unsubscribe = controller.createStateStream((notification) => {
						stream.write(`data: ${JSON.stringify(notification)}\n\n`);
					});

					// Clean up on client disconnect
					request.raw.req.on('close', () => {
						unsubscribe();
						stream.end();
					});

					return h.response(stream)
						.type('text/event-stream')
						.header('Cache-Control', 'no-cache')
						.header('Connection', 'keep-alive')
						.header('X-Accel-Buffering', 'no');
				},
				options: {
					auth: authConfig
				}
			});
		}
	};
}
