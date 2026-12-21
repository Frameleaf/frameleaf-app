import { Injectable } from '@nestjs/common';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import type { AppRestartEvent, ArgsOf } from 'src/repositories/event.repository.js';
import { MaintenanceAuthDto, MaintenanceStatusResponseDto } from 'src/dtos/maintenance.dto.js';
import { AppRepository } from 'src/repositories/app.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';

interface MaintenanceServerEvents {
  AppRestart: [AppRestartEvent];
  MaintenanceStatus: [MaintenanceStatusResponseDto];
}

interface MaintenanceClientEvents {
  AppRestartV1: [AppRestartEvent];
  MaintenanceStatusV1: [MaintenanceStatusResponseDto];
}

type SocketAuthenticator = (client: Socket) => Promise<MaintenanceAuthDto>;
type StatusListener = (status: MaintenanceStatusResponseDto) => void;

const PRIVATE_ROOM = 'private';
const PUBLIC_ROOM = 'public';

@WebSocketGateway({
  cors: true,
  path: '/api/socket.io',
  transports: ['websocket'],
})
@Injectable()
export class MaintenanceWebsocketRepository implements OnGatewayConnection, OnGatewayDisconnect, OnGatewayInit {
  private authenticator?: SocketAuthenticator;
  private onStatusChange?: StatusListener;

  @WebSocketServer()
  private server?: Server;

  constructor(
    private logger: LoggingRepository,
    private appRepository: AppRepository,
  ) {
    this.logger.setContext(MaintenanceWebsocketRepository.name);
  }

  afterInit(server: Server): void {
    this.logger.log('Initialized websocket server');
    server.on('MaintenanceStatus', (status: MaintenanceStatusResponseDto) => {
      this.onStatusChange?.(status);
    });
    server.on('AppRestart', (event: ArgsOf<'AppRestart'>, ack?: (ok: 'ok') => void) => {
      this.logger.log(`Restarting due to event... ${JSON.stringify(event)}`);
      ack?.('ok');
      this.appRepository.exitApp();
    });
  }

  clientSend<T extends keyof MaintenanceClientEvents>(
    event: T,
    room: string,
    ...data: MaintenanceClientEvents[T]
  ): void {
    this.server?.to(room).emit(event, ...data);
  }

  clientBroadcast<T extends keyof MaintenanceClientEvents>(event: T, ...data: MaintenanceClientEvents[T]): void {
    this.server?.emit(event, ...data);
  }

  serverSend<T extends keyof MaintenanceServerEvents>(event: T, ...args: MaintenanceServerEvents[T]): void {
    this.logger.debug(`Server event: ${event} (send)`);
    this.server?.serverSideEmit(event, ...args);
  }

  async handleConnection(client: Socket): Promise<void> {
    try {
      await this.authenticator!(client);
      await client.join(PRIVATE_ROOM);
      this.logger.log(`Websocket Connect:    ${client.id} (${PRIVATE_ROOM})`);
    } catch {
      await client.join(PUBLIC_ROOM);
      this.logger.log(`Websocket Connect:    ${client.id} (${PUBLIC_ROOM})`);
    }
  }

  async handleDisconnect(client: Socket): Promise<void> {
    this.logger.log(`Websocket Disconnect: ${client.id}`);
    await Promise.allSettled([client.leave(PRIVATE_ROOM), client.leave(PUBLIC_ROOM)]);
  }

  setAuthFn(fn: SocketAuthenticator): void {
    this.authenticator = fn;
  }

  setStatusUpdateFn(fn: StatusListener): void {
    this.onStatusChange = fn;
  }
}
