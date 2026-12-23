import { EventEmitter } from 'events';
import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { Redis } from 'ioredis';
import * as websocket from 'websocket';
import { DI } from '@/di-symbols.js';
import type { UsersRepository, BlockingsRepository, ChannelFollowingsRepository, FollowingsRepository, MutingsRepository, UserProfilesRepository } from '@/models/index.js';
import type { Config } from '@/config.js';
import { NoteReadService } from '@/core/NoteReadService.js';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import { NotificationService } from '@/core/NotificationService.js';
import { AuthenticateService, AuthenticationError } from './AuthenticateService.js';
import { ApiLoggerService } from './ApiLoggerService.js';
import MainStreamConnection from './stream/index.js';
import { ChannelsService } from './stream/ChannelsService.js';
import { StreamRedisDispatcher } from './stream/StreamRedisDispatcher.js';
import type { ParsedUrlQuery } from 'querystring';
import type * as http from 'node:http';

/** Answers the request with an HTTP status and closes its connection, whether or not the client closes it too. */
function refuse(request: websocket.request, status: number): void {
	request.reject(status);
	request.socket.destroySoon();
}

@Injectable()
export class StreamingApiServerService implements OnApplicationShutdown {
	private readonly dispatcher = new StreamRedisDispatcher();
	private readonly onRedisMessage = (_: string, data: string): void => {
		this.dispatcher.dispatch(data);
	};

	constructor(
		@Inject(DI.config)
		private config: Config,

		@Inject(DI.redisSubscriber)
		private redisSubscriber: Redis,

		@Inject(DI.usersRepository)
		private usersRepository: UsersRepository,

		@Inject(DI.followingsRepository)
		private followingsRepository: FollowingsRepository,

		@Inject(DI.mutingsRepository)
		private mutingsRepository: MutingsRepository,

		@Inject(DI.blockingsRepository)
		private blockingsRepository: BlockingsRepository,

		@Inject(DI.channelFollowingsRepository)
		private channelFollowingsRepository: ChannelFollowingsRepository,

		@Inject(DI.userProfilesRepository)
		private userProfilesRepository: UserProfilesRepository,
	
		private globalEventService: GlobalEventService,
		private noteReadService: NoteReadService,
		private authenticateService: AuthenticateService,
		private channelsService: ChannelsService,
		private notificationService: NotificationService,
		private apiLoggerService: ApiLoggerService,
	) {
		this.redisSubscriber.on('message', this.onRedisMessage);
	}

	public onApplicationShutdown() {
		this.redisSubscriber.off('message', this.onRedisMessage);
	}

	public attachStreamingApi(server: http.Server) {
		// Init websocket server
		const ws = new websocket.server({
			httpServer: server,
		});

		ws.on('request', async (request) => {
			// Until the request is accepted, nothing else listens for the errors of its socket.
			request.socket.on('error', () => {});

			const { i: token } = request.resourceURL.query as ParsedUrlQuery;
			if (Array.isArray(token)) {
				refuse(request, 400);
				return;
			}

			const authentication = await this.authenticateService.authenticate(token ?? null).catch(err => {
				if (err instanceof AuthenticationError) {
					refuse(request, 403);
				} else {
					this.apiLoggerService.logger.error(err);
					refuse(request, 500);
				}
				return null;
			});
			if (authentication == null) return;
			const [user, miapp] = authentication;

			if (user?.isSuspended) {
				refuse(request, 400);
				return;
			}

			// A third-party application token may open a stream only when the
			// application was granted account read access; native tokens carry the
			// user's own authority and are not restricted here.
			if (miapp != null && !miapp.permission.includes('read:account')) {
				refuse(request, 400);
				return;
			}

			const connection = request.accept();
			// Accepting drops that listener, and the connection adds its own only once the handshake is written.
			request.socket.on('error', () => {});

			const ev = new EventEmitter();
			const unregister = this.dispatcher.register(ev);

			const main = new MainStreamConnection(
				this.followingsRepository,
				this.mutingsRepository,
				this.blockingsRepository,
				this.channelFollowingsRepository,
				this.userProfilesRepository,
				this.channelsService,
				this.globalEventService,
				this.noteReadService,
				this.notificationService,
				connection, ev, user, miapp,
			);

			const intervalId = user ? setInterval(() => {
				this.usersRepository.update(user.id, {
					lastActiveDate: new Date(),
				});
			}, 1000 * 60 * 5) : null;
			if (user) {
				this.usersRepository.update(user.id, {
					lastActiveDate: new Date(),
				});
			}

			connection.once('close', () => {
				unregister();
				ev.removeAllListeners();
				main.dispose();
				if (intervalId) clearInterval(intervalId);
			});

			connection.on('message', async (data) => {
				if (data.type === 'utf8' && data.utf8Data === 'ping') {
					connection.send('pong');
				}
			});
		});
	}
}
