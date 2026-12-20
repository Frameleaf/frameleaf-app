import type {
  DefaultEventsMap,
  EventsMap,
  ReservedOrUserEventNames,
  ReservedOrUserListener,
} from '@socket.io/component-emitter';
import type { Socket } from 'socket.io-client';

export function createEventEmitter<
  ListenEvents extends EventsMap = DefaultEventsMap,
  EmitEvents extends EventsMap = ListenEvents,
  ReservedEvents extends EventsMap = NonNullable<unknown>,
>(socket: Socket<ListenEvents, EmitEvents>) {
  const on = <Ev extends ReservedOrUserEventNames<ReservedEvents, ListenEvents>>(
    ev: Ev,
    listener: ReservedOrUserListener<ReservedEvents, ListenEvents, Ev>,
  ): (() => void) => {
    // Wrap each subscription in a distinct callable so repeated disposal only removes this registration,
    // while attaching `.fn` keeps Socket.IO's direct `off(ev, listener)` matching working.
    const wrapper = function (this: unknown, ...args: unknown[]) {
      return Reflect.apply(listener, this, args);
    };
    const bound = Object.assign(wrapper, { fn: listener }) as typeof listener;

    socket.on(ev, bound);

    let disposed = false;
    return () => {
      if (disposed) {
        return;
      }
      socket.off(ev, bound);
      disposed = true;
    };
  };

  return { on };
}
